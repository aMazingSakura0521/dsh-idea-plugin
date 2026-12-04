/**
 * The JSON API the browser half calls.
 *
 * Transport: one `webServer` prefix route (`/dsh-idea-plugin/api`) with POST
 * endpoints carrying JSON bodies. In-repo packages talk to their host half
 * through generated Typert remotes; an out-of-tree bundle cannot, because those
 * are generated inside the DSH repository, so a bundle opens its own
 * `ctx.webServer` route — the same choice `dsh-ide` made.
 *
 * Guards, in order:
 *
 * 1. **The product's request fence** — `connection.requestRejection`, the call
 *    `/api` itself makes: 403 for a failed Host/Origin pair, 401 for an
 *    unauthenticated browser session. The route **fails closed**: without that
 *    service there is no authentication to lean on, and hand-rolled header
 *    checks are forgeable by any local process, so every request is refused.
 * 2. **Method and body bounds** — POST only; bodies are read with a hard byte
 *    cap so a hostile page cannot balloon the host's memory.
 *
 * P0 exposes `/health` (proves the round trip) and `/scan` (walks a directory
 * for Java sources and reports counts, which is the shape the indexer will use).
 * P1 adds the read-only Git trio, `/git/status`, `/git/log`, `/git/diff`, all
 * of which resolve the repository from the same `root`/`sessionId` root.
 */
import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { GitError, diff as gitDiff, log as gitLog, modules as gitModules, status as gitStatus } from './git.js'
import { environment } from './preflight.js'
import { listRecent, touchRecent } from './recent.js'
import { searchText } from './text.js'

/** One source of truth for the version `/health` reports. */
const { version: VERSION } = createRequire(import.meta.url)('../package.json')
/** Largest JSON body accepted, in bytes. Every endpoint here sends tiny bodies. */
const MAX_BODY_BYTES = 1024 * 1024
/** Upper bound on files one `/scan` reports; the real indexer will page instead. */
export const MAX_FILES = 20000
/** Preview window around a declaration: enough context to recognize the type. */
const PREVIEW_BEFORE = 6
const PREVIEW_AFTER = 14
/** A source file past this size is not previewed in the sidebar. */
const PREVIEW_MAX_BYTES = 256 * 1024
/** Whole-file view: how much of one source the `idea-file` tab may load. */
const FILE_MAX_BYTES = 1024 * 1024
/** Whole-file view: rows past this are cut so the browser still renders fast. */
const FILE_MAX_LINES = 4000
/**
 * Extensions the text viewer may read. A path outside this list is refused by
 * `confineFile` before any bytes are loaded.
 */
const TEXT_EXTENSIONS = new Set([
  'java', 'kt', 'kts', 'groovy', 'gradle', 'scala', 'clojure', 'xml', 'json', 'jsonc',
  'yml', 'yaml', 'properties', 'toml', 'ini', 'conf', 'cfg', 'env', 'md', 'markdown',
  'txt', 'rst', 'adoc', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'css',
  'scss', 'less', 'html', 'htm', 'py', 'rb', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cc',
  'cs', 'php', 'sh', 'bash', 'zsh', 'bat', 'cmd', 'ps1', 'sql', 'dockerfile', 'gitignore',
  'editorconfig', 'csv', 'tsv', 'proto', 'graphql', 'http', 'log',
])
/** Directories never descended into: build output, VCS metadata, dependency trees. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'target', 'build', 'out', 'dist',
  '.gradle', '.idea', '.vscode', 'bin', 'obj', '.next', 'coverage',
])

/** An API failure carrying the stable code the client branches on. */
class ApiError extends Error {
  /** @param {string} code - stable machine code. @param {string} message - human text. @param {number} [status] - HTTP status. */
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

/**
 * Build the request handler for one mounted route.
 * @param {object} ctx - host context, for the `connection` service.
 * @param {string} prefix - the route prefix without a trailing slash.
 * @param {ReturnType<typeof import('./indexer.js').createIndexer>} indexer - the Java type index.
 * @returns {{ handle: (request: any, response: any) => Promise<void> }} the handler.
 */
export function createApi(ctx, prefix, indexer) {
  return { handle }

  /**
   * Answer one request.
   * @param {any} request - Node request (async iterable of Buffers).
   * @param {any} response - Node response.
   * @returns {Promise<void>} nothing.
   */
  async function handle(request, response) {
    const rejection = fenceOf(ctx, request)
    if (rejection !== undefined) {
      send(response, rejection.status, { error: rejection })
      return
    }
    if (request.method !== 'POST') {
      send(response, 405, { error: { status: 405, code: 'IDEA_METHOD', message: 'POST is the only accepted method' } })
      return
    }
    let route
    try {
      route = (new URL(request.url ?? '/', 'http://localhost')).pathname.slice(prefix.length) || '/'
    } catch {
      send(response, 400, { error: { status: 400, code: 'IDEA_BAD_URL', message: 'the request URL is not parseable' } })
      return
    }
    let body
    try {
      body = await readJson(request)
    } catch (error) {
      const tooLarge = error instanceof Error && /body exceeds/.test(error.message)
      send(response, tooLarge ? 413 : 400, {
        error: { status: tooLarge ? 413 : 400, code: tooLarge ? 'IDEA_BODY_TOO_LARGE' : 'IDEA_BAD_BODY', message: messageOf(error) },
      })
      return
    }
    try {
      if (route === '/health') {
        send(response, 200, { ok: true, name: 'dsh-idea-plugin', version: VERSION, prefix })
        return
      }
      if (route === '/env/check') {
        send(response, 200, await environment(ctx, indexer))
        return
      }
      if (route === '/scan') {
        send(response, 200, await scan(await resolveRoot(ctx, body)))
        return
      }
      if (route === '/git/status') {
        const root = await resolveRoot(ctx, body)
        try {
          send(response, 200, await gitStatus(root))
        } catch (error) {
          // "Not a repository" is a state the panel shows, not a failure.
          if (error instanceof GitError && error.code === 'IDEA_NOT_A_REPO') {
            send(response, 200, { isRepo: false, root, changes: [] })
            return
          }
          throw error
        }
        return
      }
      if (route === '/git/modules') {
        const root = await resolveRoot(ctx, body)
        try {
          send(response, 200, await gitModules(root))
        } catch (error) {
          if (error instanceof GitError && error.code === 'IDEA_NOT_A_REPO') {
            send(response, 200, { isRepo: false, root, modules: [] })
            return
          }
          throw error
        }
        return
      }
      if (route === '/git/log') {
        send(response, 200, await gitLog(await resolveRoot(ctx, body), body?.max))
        return
      }
      if (route === '/git/diff') {
        send(response, 200, await gitDiff(await resolveRoot(ctx, body), {
          path: body?.path,
          staged: body?.staged === true,
          commit: body?.commit,
        }))
        return
      }
      if (route === '/index/status') {
        send(response, 200, await indexer.status(await resolveRoot(ctx, body)))
        return
      }
      if (route === '/index/start') {
        // The panel announces its root before the first keystroke, so a cold
        // index starts building while the user is still typing a query. It must
        // not wait for that walk: answering status is enough, and the build runs
        // behind the answer (`docs/PERFORMANCE.md` §7 P0).
        const root = await resolveRoot(ctx, body)
        indexer.announce(root)
        send(response, 200, await indexer.status(root))
        return
      }
      if (route === '/index/search') {
        const root = await resolveRoot(ctx, body)
        const query = typeof body?.query === 'string' ? body.query : ''
        const kinds = Array.isArray(body?.kinds) ? body.kinds.map(String) : undefined
        send(response, 200, await indexer.search(root, query, {
          limit: body?.limit,
          offset: body?.offset,
          kinds,
        }))
        return
      }
      if (route === '/index/files') {
        const root = await resolveRoot(ctx, body)
        const query = typeof body?.query === 'string' ? body.query : ''
        send(response, 200, await indexer.searchFiles(root, query, {
          limit: body?.limit,
          offset: body?.offset,
          // Tree mode: the whole match set instead of one page, because the panel
          // groups it by module and directory (see `FILE_TREE_MAX`).
          paths: body?.paths === true,
        }))
        return
      }
      if (route === '/index/text') {
        // "Find in path": the panel sends a literal or a regular expression and
        // gets back matches with their line and column. A pattern is compiled
        // here so a bad one is a 400 instead of an exception inside the scan.
        const query = typeof body?.query === 'string' ? body.query : ''
        if (query.trim() === '') {
          throw new ApiError('IDEA_BAD_QUERY', '"query" must not be empty', 400)
        }
        const regex = body?.regex === true
        if (regex) {
          try {
            void new RegExp(query)
          } catch {
            throw new ApiError('IDEA_BAD_PATTERN', '"query" is not a valid regular expression', 400)
          }
        }
        const root = await resolveRoot(ctx, body)
        const listing = await indexer.paths(root)
        const result = await searchText(root, {
          query,
          regex,
          caseSensitive: body?.caseSensitive === true,
          files: listing.files,
          // The listing may be capped or still growing; hand its flag on so the
          // reply keeps saying `partial` instead of claiming a complete scan.
          truncated: listing.truncated === true,
          // "Scan the rest": the panel resumes at the cursor the previous reply
          // returned, and may ask for a longer budget. Both are clamped in the
          // scanner, so a request can neither skip files nor pin the host.
          budgetMs: body?.budgetMs,
          start: body?.start,
          startFile: typeof body?.startFile === 'string' ? body.startFile : undefined,
          // Which listing this page read, and which one the previous page saw. A
          // scan spanning two listings cannot claim it read the workspace, so the
          // reply says `listingMoved` and the panel keeps offering the rest.
          listingId: listing.listingId,
          sinceListingId: Number(body?.listing) || 0,
        })
        send(response, 200, {
          ...result,
          state: listing.pending ? 'building' : result.state,
          pending: listing.pending === true,
        })
        return
      }
      if (route === '/index/preview') {
        send(response, 200, await previewFile(await resolveRoot(ctx, body), body))
        return
      }
      if (route === '/index/file') {
        send(response, 200, await readWholeFile(await resolveRoot(ctx, body), body))
        return
      }
      if (route === '/index/hierarchy') {
        // Name-based on purpose: the panel knows the declaration it is looking
        // at, and the index resolves it against what the workspace actually
        // contains. Names that resolve to nothing come back as "not indexed".
        const fqcn = typeof body?.fqcn === 'string' ? body.fqcn.trim() : ''
        const name = typeof body?.name === 'string' ? body.name.trim() : ''
        if (fqcn === '' && name === '') {
          throw new ApiError('IDEA_BAD_QUERY', '"fqcn" or "name" must name a type', 400)
        }
        send(response, 200, await indexer.hierarchy(await resolveRoot(ctx, body), { fqcn, name }))
        return
      }
      if (route === '/recent/list') {
        // The list is per workspace, so it needs the same root the index uses,
        // and it lives beside the indexes so both halves share one cache.
        const directory = indexer.cacheDirectory
        send(response, 200, await listRecent(await resolveRoot(ctx, body), { limit: body?.limit, directory }))
        return
      }
      if (route === '/recent/touch') {
        // The panel reports every file it opens; a malformed payload is a bug in
        // the caller, and it must not silently store a path outside the root.
        const directory = indexer.cacheDirectory
        const saved = await touchRecent(await resolveRoot(ctx, body), body?.entry, { directory })
        if (saved === null) throw new ApiError('IDEA_BAD_ENTRY', '"entry.file" must be a workspace-relative path', 400)
        send(response, 200, { saved })
        return
      }
      send(response, 404, { error: { status: 404, code: 'IDEA_NO_ROUTE', message: `no endpoint at "${route}"` } })
    } catch (error) {
      const known = error instanceof ApiError || error instanceof GitError
      const status = known ? error.status : 500
      const code = known ? error.code : 'IDEA_FAILED'
      const message = known ? error.message : messageOf(error)
      send(response, status, { error: { status, code, message } })
    }
  }
}

/**
 * Decide whether one request may reach the API; fails closed without the fence.
 * @param {object} ctx - host context.
 * @param {any} request - the incoming request.
 * @returns {{ status: number, code: string, message: string } | undefined} the rejection, or undefined to proceed.
 */
function fenceOf(ctx, request) {
  const connection = ctx.get('connection')
  if (connection === undefined) {
    return {
      status: 403,
      code: 'IDEA_NO_AUTH',
      message: 'no connection service: this route cannot authenticate a caller, so it refuses every request',
    }
  }
  const rejection = connection.requestRejection(request)
  if (rejection === 401) return { status: 401, code: 'IDEA_UNAUTHENTICATED', message: 'this browser session is not authenticated' }
  if (rejection !== undefined && rejection !== null && rejection !== false) {
    return { status: 403, code: 'IDEA_FORBIDDEN', message: 'the request failed the Host/Origin fence' }
  }
  return undefined
}

/** Answer one request with JSON. */
function send(response, status, body) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify(body))
}

/** Read and parse a JSON request body, refusing anything oversized. */
async function readJson(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    const buffer = /** @type {Buffer} */ (chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new Error(`the request body exceeds the ${String(MAX_BODY_BYTES)} byte limit`)
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text === '' ? {} : JSON.parse(text)
}

/** Message text of an unknown thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Resolve the directory to scan: an explicit absolute `root`, else the folder of
 * the session that asked.
 *
 * Falling back to the session's own working directory keeps the panel usable
 * without typing a path, and it is the same authority `dsh-ide` uses for its own
 * fences: a session header's `cwd`, never a path the browser invented.
 * @param {object} ctx - host context, for the `sessions` service.
 * @param {any} body - the parsed request body.
 * @returns {Promise<string>} the absolute directory.
 */
async function resolveRoot(ctx, body) {
  const asked = body?.root
  if (typeof asked === 'string' && asked.trim() !== '') {
    if (!isAbsolute(asked)) throw new ApiError('IDEA_BAD_ROOT', `"${asked}" is not an absolute path`)
    return resolve(asked)
  }
  const sessionId = body?.sessionId
  if (typeof sessionId === 'string' && sessionId !== '') {
    const sessions = ctx.get('sessions')
    const cwd = sessions?.get?.(sessionId)?.header?.cwd
    if (typeof cwd === 'string' && isAbsolute(cwd)) return resolve(cwd)
    throw new ApiError('IDEA_NO_CWD', `session "${sessionId}" has no working directory to scan`, 400)
  }
  throw new ApiError('IDEA_BAD_ROOT', 'a non-empty absolute "root" or a "sessionId" is required')
}

/**
 * Resolve a request-supplied relative file path against the workspace root and
 * prove it stays inside it.
 *
 * Two fences in one place, shared by every endpoint that reads a file:
 *
 * 1. The path must be relative — an absolute path is a browser-supplied escape
 *    attempt, not a workspace file.
 * 2. After `resolve` it must still be under `root` and different from it, which
 *    also catches `..` segments and a path that names the root itself.
 *
 * The extension whitelist is the third fence: this API serves source code to a
 * text viewer, so a request for a binary (a `.jar`, a `.png`, an `.so`) is a
 * mistake or an attempt to read something the panel never shows, and it is
 * refused before any bytes reach memory.
 * @param {string} root - the workspace root.
 * @param {any} body - `{ file }`.
 * @returns {{ file: string, path: string }} the normalised relative path (`/`
 * separated) and the absolute path to read.
 */
function confineFile(root, body) {
  const file = body?.file
  if (typeof file !== 'string' || file.trim() === '') {
    throw new ApiError('IDEA_BAD_FILE', 'a non-empty "file" relative to the workspace root is required')
  }
  if (isAbsolute(file)) throw new ApiError('IDEA_BAD_FILE', 'the file must be relative to the workspace root')
  const path = resolve(root, file)
  const back = relative(root, path)
  if (back === '' || back.startsWith('..') || isAbsolute(back)) {
    throw new ApiError('IDEA_OUTSIDE_ROOT', `"${file}" resolves outside the workspace root`)
  }
  const rel = back.replaceAll('\\', '/')
  if (!isTextPath(rel)) {
    throw new ApiError('IDEA_NOT_TEXT', `"${rel}" is not a text file this viewer can show`, 415)
  }
  return { file: rel, path }
}

/**
 * Whether a path names something the text viewer can display.
 *
 * Extension-less files (`LICENSE`, `Makefile`, `Jenkinsfile`) are text; anything
 * with a known binary extension is not. The list is deliberately a whitelist of
 * source and config extensions rather than a blacklist of binaries, so an
 * unknown format is refused instead of being read as mojibake.
 * @param {string} rel - `/` separated relative path.
 */
function isTextPath(rel) {
  const base = rel.slice(rel.lastIndexOf('/') + 1).toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return true
  return TEXT_EXTENSIONS.has(base.slice(dot + 1))
}

/**
 * Read a slice of one source file for the panel's preview.
 *
 * Read-only and fenced twice: the path must be relative (an absolute path is a
 * browser-supplied escape attempt) and must still resolve inside `root` after
 * normalization, which also catches `..` segments.
 * @param {string} root - the workspace root.
 * @param {any} body - `{ file, line }`.
 */
async function previewFile(root, body) {
  const { file: rel, path: resolved } = confineFile(root, body)
  let source
  try {
    const info = await fs.stat(resolved)
    if (!info.isFile()) throw new Error('not a file')
    if (info.size > PREVIEW_MAX_BYTES) throw new ApiError('IDEA_TOO_LARGE', `"${rel}" is larger than ${String(PREVIEW_MAX_BYTES)} bytes`)
    source = await fs.readFile(resolved, 'utf8')
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError('IDEA_NOT_FOUND', `"${rel}" cannot be read`, 404)
  }
  const all = source.split(/\r?\n/)
  const asked = Number.isInteger(body?.line) && body.line > 0 ? body.line : 1
  const first = Math.max(1, asked - PREVIEW_BEFORE)
  const last = Math.min(all.length, asked + PREVIEW_AFTER)
  /** @type {Array<{ number: number, text: string }>} */
  const lines = []
  for (let number = first; number <= last; number += 1) {
    lines.push({ number, text: all[number - 1] ?? '' })
  }
  return { file: rel, line: asked, startLine: first, endLine: last, total: all.length, lines }
}

/**
 * Read one whole source file for the `idea-file` tab.
 *
 * Same two fences as the preview: the path is relative to the root and must
 * still resolve inside it. The response carries line numbers so the viewer can
 * highlight the declaration it was opened for.
 * @param {string} root - the workspace root.
 * @param {any} body - `{ file, line }`.
 */
async function readWholeFile(root, body) {
  const { file: rel, path: resolved } = confineFile(root, body)
  let source
  let size
  try {
    const info = await fs.stat(resolved)
    if (!info.isFile()) throw new Error('not a file')
    if (info.size > FILE_MAX_BYTES) throw new ApiError('IDEA_TOO_LARGE', `"${rel}" is larger than ${String(FILE_MAX_BYTES)} bytes`)
    size = info.size
    source = await fs.readFile(resolved, 'utf8')
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError('IDEA_NOT_FOUND', `"${rel}" cannot be read`, 404)
  }
  const all = source.split(/\r?\n/)
  const asked = Number.isInteger(body?.line) && body.line > 0 ? body.line : 1
  const total = all.length
  const kept = Math.min(total, FILE_MAX_LINES)
  /** @type {Array<{ number: number, text: string }>} */
  const lines = []
  for (let number = 1; number <= kept; number += 1) {
    lines.push({ number, text: all[number - 1] ?? '' })
  }
  return {
    file: rel,
    line: Math.min(asked, Math.max(kept, 1)),
    total,
    truncated: kept < total,
    bytes: size,
    lines,
  }
}

/**
 * Walk a directory tree and report the Java sources under it.
 *
 * P0 shape only: it counts `.java` files and bytes, skipping build output and
 * dependency trees. The indexer (P2) reuses the same walk with a parse step.
 * @param {string} root - absolute directory path.
 * @returns {Promise<object>} the scan report.
 */
async function scan(root) {
  const resolved = resolve(root)
  let info
  try {
    info = await fs.stat(resolved)
  } catch {
    throw new ApiError('IDEA_NOT_FOUND', `"${resolved}" does not exist`, 404)
  }
  if (!info.isDirectory()) throw new ApiError('IDEA_NOT_DIR', `"${resolved}" is not a directory`)

  const started = Date.now()
  let files = 0
  let bytes = 0
  let directories = 0
  let truncated = false
  /** @type {string[]} */
  const sample = []
  /** @type {Array<{ path: string, depth: number }>} */
  const stack = [{ path: resolved, depth: 0 }]
  while (stack.length > 0) {
    const { path: dir } = /** @type {{ path: string }} */ (stack.pop())
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    directories += 1
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        stack.push({ path: full, depth: 1 })
        continue
      }
      if (!entry.isFile() || !entry.name.endsWith('.java')) continue
      files += 1
      if (sample.length < 5) sample.push(full.slice(resolved.length + 1))
      try {
        bytes += (await fs.stat(full)).size
      } catch {
        // A file that vanished mid-walk only loses its byte count.
      }
      if (files >= MAX_FILES) {
        truncated = true
        break
      }
    }
    if (truncated) break
  }
  return {
    root: resolved,
    files,
    bytes,
    directories,
    truncated,
    sample,
    ms: Date.now() - started,
  }
}
