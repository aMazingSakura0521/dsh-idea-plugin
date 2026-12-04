/**
 * Workspace text search: the "find this string anywhere" mode, matching the
 * contents of the files under the root instead of their names.
 *
 * The declaration index is the wrong tool for this. A declaration index knows
 * types; a message like "未获取到平台应用对象" lives in a string literal in some
 * `.java` or `.properties` file, and the only way to find it without a full-text
 * engine is to read the files.
 *
 * The model is a bounded scan, not an index:
 * - every file under the root is walked with the index's skip list, so
 *   `node_modules`, `target` and `.git` never slow a query down;
 * - each file is read once, up to 1 MiB, skipping anything whose first 8 KiB
 *   contain a NUL byte (a jar, a class file, an image);
 * - lines are matched one at a time, so the reply carries the line number and
 *   the column the panel needs to jump to; a pattern that would cross a line
 *   boundary is not supported and is documented as such;
 * - the scan stops at a match cap or a time budget and says so, because a
 *   keystroke must never queue behind a five-minute scan of a monorepo.
 *
 * Nothing here writes, caches or watches: every query re-reads the files that
 * match, which is also why edits are visible immediately.
 */
import { open, readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { SKIP_DIRS } from './indexer.js'

/** Files above this size are searched up to the cap, not skipped. */
export const TEXT_MAX_BYTES = 1024 * 1024

/** Matches returned per query. Beyond this the panel would not render them usably. */
export const TEXT_MAX_MATCHES = 300

/** Files walked per query; a monorepo outside this budget gets a partial answer. */
const TEXT_MAX_FILES = 20000

/** Wall-clock budget for one query, so a keystroke cannot block the host. */
const TEXT_BUDGET_MS = 8000

/** Files read at once. Enough to keep a warm page cache busy, not enough to thrash. */
const READ_CONCURRENCY = 8

/** Lines are shown around the hit; longer ones are clipped with an ellipsis. */
const TEXT_LINE_CHARS = 400

/**
 * List every file under `root`, honouring the index's skip list.
 * @param {string} root
 * @returns {Promise<{ files: string[], truncated: boolean }>}
 */
async function listFiles(root) {
  /** @type {string[]} */
  const files = []
  let truncated = false
  const stack = [root]
  while (stack.length > 0) {
    const dir = /** @type {string} */ (stack.pop())
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      if (files.length >= TEXT_MAX_FILES) {
        truncated = true
        stack.length = 0
        break
      }
      files.push(full)
    }
  }
  return { files, truncated }
}

/**
 * Read at most `TEXT_MAX_BYTES` of a file as text.
 * @param {string} full
 * @returns {Promise<{ text: string, binary: boolean, capped: boolean } | null>}
 */
async function readTextFile(full) {
  let handle
  try {
    handle = await open(full, 'r')
    const buffer = Buffer.allocUnsafe(TEXT_MAX_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, TEXT_MAX_BYTES, 0)
    const head = buffer.subarray(0, bytesRead)
    // A NUL byte in the first bytes is the cheap, OS-independent binary test;
    // opening a jar as UTF-8 would otherwise produce one giant "line".
    if (head.subarray(0, 8192).includes(0)) return { text: '', binary: true, capped: false }
    return { text: head.toString('utf8'), binary: false, capped: bytesRead === TEXT_MAX_BYTES }
  } catch {
    // Vanished, unreadable or a directory in disguise: a scan skips it.
    return null
  } finally {
    await handle?.close?.()
  }
}

/**
 * Clip one line around the hit so a minified file cannot blow up the reply.
 * @param {string} line
 * @param {number} column - zero-based index of the match in `line`.
 * @returns {string}
 */
function clipLine(line, column) {
  const trimmed = line.replace(/\s+$/, '')
  if (trimmed.length <= TEXT_LINE_CHARS) return trimmed
  const from = Math.max(0, Math.min(column - 80, trimmed.length - TEXT_LINE_CHARS))
  const head = from > 0 ? '…' : ''
  const tail = from + TEXT_LINE_CHARS < trimmed.length ? '…' : ''
  return head + trimmed.slice(from, from + TEXT_LINE_CHARS) + tail
}

/**
 * Build the per-query matcher once and reuse it for every line.
 * @param {{ query: string, regex: boolean, caseSensitive: boolean }} options
 */
function buildMatcher(options) {
  if (options.regex) {
    // Constructed by the route already, so an invalid pattern is a 400 there.
    return { pattern: new RegExp(options.query, options.caseSensitive ? 'g' : 'gi'), needle: '', caseSensitive: options.caseSensitive }
  }
  return { pattern: null, needle: options.caseSensitive ? options.query : options.query.toLowerCase(), caseSensitive: options.caseSensitive }
}

/**
 * The zero-based columns of every match in one line, at most `cap` of them.
 * @param {string} line
 * @param {{ pattern: RegExp | null, needle: string, caseSensitive: boolean }} matcher
 * @param {number} cap
 * @returns {number[]}
 */
function columnsOf(line, matcher, cap) {
  /** @type {number[]} */
  const columns = []
  if (matcher.pattern !== null) {
    matcher.pattern.lastIndex = 0
    let found
    while ((found = matcher.pattern.exec(line)) !== null) {
      columns.push(found.index)
      if (columns.length >= cap) break
      // A zero-width match would otherwise spin forever at the same index.
      if (found[0] === '') matcher.pattern.lastIndex += 1
    }
    return columns
  }
  const haystack = matcher.caseSensitive ? line : line.toLowerCase()
  let at = haystack.indexOf(matcher.needle)
  while (at !== -1) {
    columns.push(at)
    if (columns.length >= cap) break
    at = haystack.indexOf(matcher.needle, at + matcher.needle.length)
  }
  return columns
}

/**
 * Search the contents of every file under `root`.
 *
 * The caller usually already has the workspace's file list (the type index walks
 * it for "Go to File"), so `options.files` lets the scan reuse it instead of
 * walking the tree a second time — that second walk was 8.2 s on the benchmark
 * corpus (`docs/PERFORMANCE.md` §7 P0).
 *
 * @param {string} root - absolute workspace root.
 * @param {{ query: string, regex?: boolean, caseSensitive?: boolean, files?: string[], truncated?: boolean }} options
 * @returns {Promise<{
 *   state: 'ready',
 *   root: string,
 *   query: string,
 *   regex: boolean,
 *   caseSensitive: boolean,
 *   matches: Array<{ file: string, line: number, column: number, text: string }>,
 *   total: number,
 *   files: number,
 *   matchedFiles: number,
 *   skippedBinary: number,
 *   capped: boolean,
 *   partial: boolean,
 *   truncatedFiles: boolean,
 *   ms: number,
 * }>}
 */
export async function searchText(root, options) {
  const started = Date.now()
  const caseSensitive = options.caseSensitive === true
  const regex = options.regex === true
  const matcher = buildMatcher({ query: options.query, regex, caseSensitive })
  const listed = Array.isArray(options.files)
    // Workspace-relative in, absolute out: the reader below opens what it gets.
    ? { files: options.files.map((rel) => join(root, rel)), truncated: options.truncated === true }
    : await listFiles(root)

  /** @type {Array<{ file: string, line: number, column: number, text: string }>} */
  const matches = []
  let scanned = 0
  let matchedFiles = 0
  let skippedBinary = 0
  let capped = false
  let partial = listed.truncated

  for (let start = 0; start < listed.files.length; start += READ_CONCURRENCY) {
    if (matches.length >= TEXT_MAX_MATCHES || Date.now() - started > TEXT_BUDGET_MS) {
      partial = true
      capped = matches.length >= TEXT_MAX_MATCHES
      break
    }
    const chunk = listed.files.slice(start, start + READ_CONCURRENCY)
    const read = await Promise.all(chunk.map((full) => readTextFile(full)))
    for (let index = 0; index < chunk.length; index += 1) {
      const loaded = read[index]
      scanned += 1
      if (loaded === null) continue
      if (loaded.binary) {
        skippedBinary += 1
        continue
      }
      const rel = relative(root, chunk[index]).split(sep).join('/')
      const lines = loaded.text.split('\n')
      let foundInFile = 0
      for (let at = 0; at < lines.length; at += 1) {
        if (foundInFile >= 50) {
          // One file rarely needs more than a screenful; the panel opens it anyway.
          break
        }
        const columns = columnsOf(lines[at], matcher, 50 - foundInFile)
        if (columns.length === 0) continue
        for (const column of columns) {
          if (matches.length >= TEXT_MAX_MATCHES) {
            capped = true
            partial = true
            break
          }
          matches.push({ file: rel, line: at + 1, column: column + 1, text: clipLine(lines[at], column) })
          foundInFile += 1
        }
        if (capped) break
      }
      if (foundInFile > 0) matchedFiles += 1
      if (capped) break
    }
    if (capped) break
  }

  return {
    state: 'ready',
    root,
    query: options.query,
    regex,
    caseSensitive,
    matches,
    total: matches.length,
    files: scanned,
    matchedFiles,
    skippedBinary,
    capped,
    partial,
    truncatedFiles: listed.truncated,
    ms: Date.now() - started,
  }
}
