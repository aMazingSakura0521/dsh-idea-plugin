/**
 * Workspace text search: the "find this string anywhere" mode, matching the
 * contents of the files under the root instead of their names.
 *
 * The declaration index is the wrong tool for this. A declaration index knows
 * types; a message like "order not found" lives in a string literal in some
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
 *   keystroke must never queue behind a five-minute scan of a monorepo. It also
 *   reports the cursor it stopped at, so a workspace bigger than one budget can
 *   be finished with a second call instead of quietly reporting less.
 *
 * Nothing here writes, caches or watches: every query re-reads the files that
 * match, which is also why edits are visible immediately.
 */
import { open, readdir } from 'node:fs/promises'
import { extname, join, relative, sep } from 'node:path'
import { SKIP_DIRS } from './indexer.js'

/** Files above this size are searched up to the cap, not skipped. */
export const TEXT_MAX_BYTES = 1024 * 1024

/** Matches returned per query. Beyond this the panel would not render them usably. */
export const TEXT_MAX_MATCHES = 300

/**
 * Matches kept per file. A file with more hits than this is reported once and
 * counted in `fileCapped`, so a "complete" scan never passes off a clipped file
 * as a fully read one.
 */
const MAX_MATCHES_PER_FILE = 50

/** Files walked per query; a monorepo outside this budget gets a partial answer. */
const TEXT_MAX_FILES = 20000

/** Wall-clock budget for one query, so a keystroke cannot block the host. */
const TEXT_BUDGET_MS = 8000

/**
 * Bounds for a caller-supplied budget. The panel asks for a bigger one when the
 * user clicks "scan the rest"; a request can never pin the host for longer than
 * a minute, which keeps one search from starving the other routes.
 */
export const TEXT_MIN_BUDGET_MS = 1000
export const TEXT_MAX_BUDGET_MS = 60000

/**
 * Extensions that hold source or configuration, scanned before everything else.
 *
 * On a monorepo the budget runs out long before the file list does (54,922
 * files, ~16,000 scanned in 8 s on the benchmark corpus), and walk order mixes
 * 10,315 `.md` documents and a few thousand images into the first screenful. A
 * stable partition puts the files a developer is searching first, so the part
 * that fits in the budget is the part that matters — and the cursor in the
 * reply still lets the panel scan the remainder.
 */
const SOURCE_EXTENSIONS = new Set([
  '.java', '.kt', '.kts', '.groovy', '.scala', '.xml', '.properties', '.yml', '.yaml',
  '.json', '.sql', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.css', '.scss',
  '.less', '.html', '.htm', '.jsp', '.ftl', '.vm', '.gradle', '.md', '.txt', '.sh',
  '.bat', '.cmd', '.ps1', '.conf', '.ini', '.toml', '.graphql', '.proto',
])

/**
 * Clamp a caller-supplied budget to the documented bounds.
 * @param {unknown} asked
 * @returns {number}
 */
function clampBudget(asked) {
  const value = Number(asked)
  if (!Number.isFinite(value)) return TEXT_BUDGET_MS
  return Math.min(TEXT_MAX_BUDGET_MS, Math.max(TEXT_MIN_BUDGET_MS, Math.round(value)))
}

/**
 * Stable partition: source-like files first, in their original order, then the
 * rest in their original order.
 *
 * Deterministic for a given listing, but the listing itself can be replaced
 * between two pages (the indexer refreshes it in the background), so a bare
 * index is not a safe cursor: the reply carries the cursor *file* as well, and
 * the continuation seeks it back with `indexOf`.
 * @param {string[]} files
 * @returns {string[]}
 */
function orderedFiles(files) {
  /** @type {string[]} */
  const source = []
  /** @type {string[]} */
  const other = []
  for (const file of files) {
    if (SOURCE_EXTENSIONS.has(extname(file).toLowerCase())) source.push(file)
    else other.push(file)
  }
  return source.length === 0 || other.length === 0 ? files.slice() : source.concat(other)
}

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
 * @param {{
 *   query: string,
 *   regex?: boolean,
 *   caseSensitive?: boolean,
 *   files?: string[],
 *   truncated?: boolean,
 *   budgetMs?: number,
 *   start?: number,
 *   startFile?: string,
 *   listingId?: number,
 *   sinceListingId?: number,
 * }} options - `start` is the cursor a previous call returned as `next`; the
 *   scan resumes there, which is how the panel walks a workspace bigger than one
 *   budget instead of silently reporting the files it never read. `startFile`
 *   (the previous reply's `nextFile`) is preferred when it is present: the
 *   listing can be refreshed between two pages, and a path survives that where
 *   a bare index would not. `listingId` identifies the list this page reads and
 *   `sinceListingId` the one the previous page read; when they differ the reply
 *   says `listingMoved`, because a position is not enough to promise that every
 *   file was seen — a file inserted above the cursor is unreachable by index.
 * @returns {Promise<{
 *   state: 'ready',
 *   root: string,
 *   query: string,
 *   regex: boolean,
 *   caseSensitive: boolean,
 *   matches: Array<{ file: string, line: number, column: number, text: string }>,
 *   total: number,
 *   files: number,
 *   totalFiles: number,
 *   matchedFiles: number,
 *   skippedBinary: number,
 *   capped: boolean,
 *   fileCapped: number,
 *   partial: boolean,
 *   truncatedFiles: boolean,
 *   next: number | null,
 *   nextFile: string | null,
 *   listingId: number,
 *   listingMoved: boolean,
 *   budgetMs: number,
 *   ms: number,
 * }>}
 */
export async function searchText(root, options) {
  const started = Date.now()
  const budgetMs = clampBudget(options.budgetMs)
  const caseSensitive = options.caseSensitive === true
  const regex = options.regex === true
  const matcher = buildMatcher({ query: options.query, regex, caseSensitive })
  const walked = Array.isArray(options.files)
    ? { files: options.files, truncated: options.truncated === true }
    : await listFiles(root)
  // Source files first, then the rest, both in listing order. The order is
  // computed on relative paths and only then resolved, so the prefix the cursor
  // walked is always the same set of files.
  const orderedRel = orderedFiles(
    Array.isArray(options.files) ? options.files : walked.files.map((full) => relative(root, full).split(sep).join('/')),
  )
  const ordered = orderedRel.map((rel) => join(root, rel))
  const totalFiles = ordered.length
  const listingId = Number(options.listingId) || 0
  const sinceListingId = Number(options.sinceListingId) || 0
  // A different list of files from the one the previous page read. The pages can
  // still continue (a path anchor keeps them honest), but the reply must not let
  // the panel add them up into "read everything": a file added above the cursor
  // is behind every position the cursor knows about.
  const listingMoved = sinceListingId > 0 && listingId > 0 && sinceListingId !== listingId
  let start = Math.min(totalFiles, Math.max(0, Math.floor(Number(options.start) || 0)))
  if (typeof options.startFile === 'string' && options.startFile !== '') {
    // A listing refresh reorders nothing but can shift every index after an added
    // or removed file; the path is what actually identifies where we stopped.
    const found = orderedRel.indexOf(options.startFile)
    // Never move the resume point *forward* past the index the caller sent: a
    // file added above the cursor shifts every path down, and starting at the
    // shifted position would silently leave the files in between unread — the
    // same silent gap this cursor exists to remove. Re-reading a file instead is
    // free: the panel drops a row it already shows.
    if (found >= 0) start = Math.min(start, found)
  }

  /** @type {Array<{ file: string, line: number, column: number, text: string }>} */
  const matches = []
  let scanned = 0
  let matchedFiles = 0
  let skippedBinary = 0
  let capped = false
  let fileCapped = 0
  let partial = walked.truncated
  let consumed = start

  for (let from = start; from < ordered.length; from += READ_CONCURRENCY) {
    if (matches.length >= TEXT_MAX_MATCHES || Date.now() - started > budgetMs) {
      partial = true
      capped = matches.length >= TEXT_MAX_MATCHES
      break
    }
    const chunk = ordered.slice(from, from + READ_CONCURRENCY)
    const read = await Promise.all(chunk.map((full) => readTextFile(full)))
    // Index inside the chunk where the match cap stopped us, so `next` points at
    // the file whose matches were cut off and the continuation reads it again.
    let stopAt = -1
    for (let index = 0; index < chunk.length; index += 1) {
      const loaded = read[index]
      scanned += 1
      if (loaded === null) continue
      if (loaded.binary) {
        skippedBinary += 1
        continue
      }
      const rel = orderedRel[from + index]
      const lines = loaded.text.split('\n')
      let foundInFile = 0
      for (let at = 0; at < lines.length; at += 1) {
        const columns = columnsOf(lines[at], matcher, MAX_MATCHES_PER_FILE - foundInFile)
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
        if (foundInFile >= MAX_MATCHES_PER_FILE) {
          // One file rarely needs more than a screenful, so the rest is skipped —
          // but only when it really holds another hit. A file with exactly the cap
          // (every file ends in a newline) is not clipped, and a clipped one is
          // counted so the reply never claims a complete page it did not read.
          // The line the cap landed on counts too: a minified file can hold every
          // hit on one physical line, and looking only at the lines below it would
          // report a page it never finished.
          const onLine = columnsOf(lines[at], matcher, MAX_MATCHES_PER_FILE + 1).length
          const rest = lines.slice(at + 1)
          if (onLine > columns.length || rest.some((line) => columnsOf(line, matcher, 1).length > 0)) fileCapped += 1
          break
        }
      }
      if (foundInFile > 0) matchedFiles += 1
      if (capped) {
        stopAt = index
        break
      }
    }
    consumed = stopAt === -1 ? from + chunk.length : from + stopAt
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
    totalFiles,
    matchedFiles,
    skippedBinary,
    capped,
    fileCapped,
    partial,
    truncatedFiles: walked.truncated,
    // How many candidate positions this page advanced past. Additive across
    // pages (`start + covered` is the next page's start), unlike `files`, which
    // counts the files actually opened and therefore re-counts the cursor file.
    covered: consumed - start,
    // Where the next call should start; null once every candidate was read. Both
    // forms are returned: the index for the common case, the file name so a
    // refreshed listing cannot move the resume point.
    next: consumed >= totalFiles ? null : consumed,
    nextFile: consumed >= totalFiles ? null : orderedRel[consumed],
    listingId,
    listingMoved,
    budgetMs,
    ms: Date.now() - started,
  }
}
