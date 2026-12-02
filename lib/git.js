/**
 * Read-only Git access for the panel.
 *
 * Every command is a fixed argv array handed to `execFile` — there is no shell,
 * so a path or branch name cannot become an option or a command. The three
 * operations are exactly the read-only ones the panel needs: status, log, and a
 * bounded diff. Nothing here writes to a repository, a config, or the index.
 *
 * `git` is located by `executables.js` — the plugin's config `gitPath`, then
 * `DSH_IDEA_GIT`, then PATH, then the platform's usual install folders — because
 * a GUI host often inherits a PATH that predates the Git for Windows install. A
 * missing executable surfaces as `IDEA_GIT_MISSING` so the panel can say so
 * instead of showing an empty repository.
 */
import { execFile } from 'node:child_process'
import { readdir, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'

import { clearExecutableCache, resolveExecutable } from './executables.js'

const execFileAsync = promisify(execFile)

/** Give up on a repository the panel cannot rank in a human timescale. */
const DEFAULT_TIMEOUT_MS = 20_000
/** Bounded stdout: a huge diff tail is useless in a 360px panel. */
const DEFAULT_MAX_BYTES = 8 << 20

/** A refusal the panel can explain, tagged with a stable code. */
export class GitError extends Error {
  /**
   * @param {string} code - stable error tag, e.g. `IDEA_NOT_A_REPO`.
   * @param {string} message - human sentence.
   * @param {number} status - HTTP status for the route layer.
   */
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'GitError'
    this.code = code
    this.status = status
  }
}

/**
 * The message a missing git produces, on every path that can discover it.
 */
const GIT_MISSING_MESSAGE = 'git was not found on PATH or in the usual install folders (pin it with the plugin config gitPath or DSH_IDEA_GIT)'

/**
 * Run one git command without a shell.
 * @param {string} cwd - directory to run in (always explicit).
 * @param {readonly string[]} args - argv after `git`, never built from shell text.
 * @param {{ timeout?: number, maxBytes?: number }} [options] - resource caps.
 * @returns {Promise<string>} stdout.
 */
async function run(cwd, args, options = {}) {
  const { timeout = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES } = options
  // Check the directory first: `execFile` reports a missing cwd as ENOENT too,
  // which would otherwise be misread as "git is not installed".
  try {
    const info = await stat(cwd)
    if (!info.isDirectory()) throw new GitError('IDEA_NOT_FOUND', `"${cwd}" is not a directory`, 404)
  } catch (cause) {
    if (cause instanceof GitError) throw cause
    throw new GitError('IDEA_NOT_FOUND', `"${cwd}" does not exist`, 404)
  }

  /**
   * Spawn one already-resolved binary.
   * @param {string} binary - absolute executable path.
   * @returns {Promise<string>} stdout.
   */
  const spawn = async (binary) => {
    const { stdout } = await execFileAsync(binary, args, {
      cwd,
      timeout,
      maxBuffer: maxBytes,
      windowsHide: true,
      encoding: 'utf8',
      // Inherit the owner's environment so Git for Windows finds its own
      // helpers, but never load a pager or prompt: the panel must not block.
      env: {
        ...process.env,
        GIT_PAGER: 'cat',
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        LC_ALL: 'C.UTF-8',
      },
    })
    return stdout
  }

  try {
    const binary = resolveExecutable('git')
    if (binary === null) throw new GitError('IDEA_GIT_MISSING', GIT_MISSING_MESSAGE, 500)
    try {
      return await spawn(binary)
    } catch (cause) {
      if (cause === null || typeof cause !== 'object' || cause.code !== 'ENOENT') throw cause
      // The memoized path is stale (git was uninstalled or moved): search again
      // once, then let the failure surface.
      clearExecutableCache()
      const retry = resolveExecutable('git')
      if (retry === null || retry === binary) throw cause
      return await spawn(retry)
    }
  } catch (cause) {
    if (cause && cause.code === 'ENOENT') throw new GitError('IDEA_GIT_MISSING', GIT_MISSING_MESSAGE, 500)
    if (cause && (cause.killed || cause.signal === 'SIGTERM')) {
      throw new GitError('IDEA_GIT_TIMEOUT', `git ${args[0]} did not finish in ${timeout} ms`, 504)
    }
    if (cause instanceof GitError) throw cause
    const stderr = typeof cause?.stderr === 'string' ? cause.stderr.trim() : ''
    throw new GitError('IDEA_GIT_FAILED', stderr === '' ? String(cause?.message ?? cause) : stderr, 400)
  }
}

/**
 * Resolve the repository that owns `root`, or refuse.
 * @param {string} root - absolute directory the panel asked about.
 * @returns {Promise<string>} the repository top level.
 */
export async function openRepo(root) {
  let toplevel
  try {
    toplevel = (await run(root, ['rev-parse', '--show-toplevel'])).trim()
  } catch (error) {
    // Outside a repository this is the normal state of an ordinary folder, not
    // a failed command: `git status` there is just as normal, so surface it as
    // its own tag and let the caller answer `isRepo: false`.
    if (error instanceof GitError && /not a git repository/i.test(error.message)) {
      throw new GitError('IDEA_NOT_A_REPO', `"${root}" is not inside a git repository`, 400)
    }
    throw error
  }
  if (toplevel === '') throw new GitError('IDEA_NOT_A_REPO', `"${root}" is not inside a git repository`, 400)
  return toplevel.replace(/\\/g, '/')
}

/**
 * Working-tree status plus the branch summary.
 * @param {string} root - absolute directory inside the repository.
 * @returns {Promise<object>} `{ repo, branch, upstream, ahead, behind, changes }`.
 */
export async function status(root) {
  const repo = await openRepo(root)
  // `--untracked-files=all` lists the files inside a brand-new directory instead
  // of collapsing the whole directory into one `dir/` entry: an IDE shows what
  // changed, and a directory line cannot be diffed or opened.
  const raw = await run(repo, ['status', '--porcelain=v2', '--branch', '--untracked-files=all'], { maxBytes: 32 * 1024 * 1024 })
  const result = { isRepo: true, repo, branch: null, upstream: null, ahead: 0, behind: 0, changes: [] }
  for (const line of raw.split('\n')) {
    if (line === '') continue
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length)
      result.branch = head === '(detached)' ? null : head
      continue
    }
    if (line.startsWith('# branch.upstream ')) {
      result.upstream = line.slice('# branch.upstream '.length)
      continue
    }
    if (line.startsWith('# branch.ab ')) {
      const match = /\+(\d+) -(\d+)/.exec(line)
      if (match) {
        result.ahead = Number(match[1])
        result.behind = Number(match[2])
      }
      continue
    }
    if (line.startsWith('1 ') || line.startsWith('2 ')) {
      // `1 XY sub mH mI mW hH hI path`, `2 XY ... Xscore path<TAB>origPath`
      const fields = line.split(' ')
      const xy = fields[1] ?? '..'
      const path = fields.slice(8).join(' ').split('\t')[0]
      result.changes.push({ path, change: xy, staged: xy[0] !== '.', untracked: false })
      continue
    }
    if (line.startsWith('u ')) {
      const fields = line.split(' ')
      result.changes.push({ path: fields.slice(10).join(' '), change: 'UU', staged: false, untracked: false, conflicted: true })
      continue
    }
    if (line.startsWith('? ')) {
      result.changes.push({ path: line.slice(2), change: '??', staged: false, untracked: true })
      continue
    }
  }
  return result
}

/**
 * Recent commits, newest first.
 * @param {string} root - absolute directory inside the repository.
 * @param {number} max - how many commits to return.
 * @returns {Promise<object>} `{ repo, commits: [{ short, hash, author, date, refs, subject }] }`.
 */
export async function log(root, max = 30) {
  const repo = await openRepo(root)
  // The panel sends a number; a hostile or buggy caller may send anything, so
  // coerce before it reaches argv (`-nNaN` is a git error, not a limit).
  const asked = Number.isFinite(Number(max)) ? Math.trunc(Number(max)) : 30
  const count = Math.min(Math.max(1, asked), 200)
  // A tab between fields, a newline between commits: subjects may contain
  // anything else, so the split stays unambiguous.
  const raw = await run(repo, ['log', `-n${count}`, '--date=iso-strict', '--pretty=format:%h%x09%H%x09%an%x09%aI%x09%D%x09%s'])
  const commits = raw
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [short, hash, author, date, refs, ...subject] = line.split('\t')
      return { short, hash, author, date, refs: refs === '' ? '' : refs, subject: subject.join('\t') }
    })
  return { repo, commits }
}

/** Reject argv fragments that could be read as options. */
function safePath(path) {
  if (typeof path !== 'string' || path === '') return null
  if (path.startsWith('-')) throw new GitError('IDEA_BAD_PATH', `"${path}" cannot be used as a path`, 400)
  return path
}

/**
 * One bounded unified diff: working tree by default, index with `staged`,
 * or the patch a commit introduced with `commit`.
 * @param {string} root - absolute directory inside the repository.
 * @param {{ path?: string, staged?: boolean, commit?: string }} [options] - what to diff.
 * @returns {Promise<object>} `{ repo, diff, truncated }`.
 */
export async function diff(root, options = {}) {
  const repo = await openRepo(root)
  const args = ['diff', '--no-color', '--unified=3']
  if (options.staged === true) args.push('--cached')
  else if (typeof options.commit === 'string' && options.commit !== '') {
    if (!/^[0-9a-f]{4,40}$/i.test(options.commit)) {
      throw new GitError('IDEA_BAD_COMMIT', `"${options.commit}" is not a commit id`, 400)
    }
    args.push(`${options.commit}^!`)
  }
  const path = safePath(options.path)
  if (path !== null) args.push('--', path)
  const raw = await run(repo, args)
  const truncated = raw.length >= DEFAULT_MAX_BYTES
  return { repo, diff: raw, truncated }
}

/** Build files that mark a directory as a project module. */
const MODULE_MARKERS = new Set([
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'settings.gradle',
  'settings.gradle.kts',
])

/**
 * Directory modules of the repository: the root itself plus each direct
 * subdirectory that carries a Maven/Gradle build file.
 *
 * The change list groups by module the way IDEA does, and the grouping has to be
 * computed here because the browser half cannot read the working tree.
 *
 * @param {string} root - absolute directory inside the repository.
 * @returns {Promise<{ isRepo: boolean, repo: string, modules: Array<{ dir: string, name: string }> }>}
 */
export async function modules(root) {
  const repo = await openRepo(root)
  const found = [{ dir: '', name: basename(repo) }]
  let entries
  try {
    entries = await readdir(repo, { withFileTypes: true })
  } catch {
    return { isRepo: true, repo, modules: found }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    try {
      const inner = await readdir(join(repo, entry.name))
      if (inner.some((name) => MODULE_MARKERS.has(name))) {
        found.push({ dir: entry.name, name: entry.name })
      }
    } catch {
      // Unreadable directory: simply not a module.
    }
  }
  return { isRepo: true, repo, modules: found }
}
