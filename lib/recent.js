/**
 * Recent files: the host half of IDEA's Ctrl+E.
 *
 * The panel already knows which file it just opened — that is exactly the
 * moment to record it. Keeping the list here rather than in the browser has two
 * reasons: it survives a cleared page storage, and every right-sidebar tab (the
 * panel itself, a code tab, a future entry point) shares one list instead of
 * each keeping its own.
 *
 * The store is one small JSON file under the index cache directory, keyed by
 * workspace root, so two workspaces do not pollute each other's history. Writes
 * are serialised and atomic (temp file + rename): a crash mid-write must not
 * leave the list unreadable.
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { cacheDir } from './indexer.js'

const VERSION = 1

/** How many files one workspace remembers. IDEA's own cap is the same order. */
const PER_ROOT = 60

/** A guard so a long-lived install cannot grow one JSON file without bound. */
const MAX_ROOTS = 50

/** Longest path this list will store; anything longer is not a workspace file. */
const MAX_FILE = 400

let writeQueue = Promise.resolve()
let tempCounter = 0

/** @param {string} [directory] */
export function recentPath(directory) {
  return join(directory ?? cacheDir(), 'recent.json')
}

/** @param {string} [directory] @returns {Promise<{version: number, roots: Record<string, any[]>}>} */
async function readStore(directory) {
  try {
    const raw = await readFile(recentPath(directory), 'utf8')
    const parsed = JSON.parse(raw)
    if (parsed !== null && typeof parsed === 'object' && parsed.version === VERSION && parsed.roots !== null && typeof parsed.roots === 'object') {
      return parsed
    }
  } catch {
    // Missing or unreadable file: start a fresh list. This is a convenience
    // cache, never a source of truth, so degradation is silent.
  }
  return { version: VERSION, roots: {} }
}

/** @param {{version: number, roots: Record<string, any[]>}} store @param {string} [directory] */
async function writeStore(store, directory) {
  const path = recentPath(directory)
  await mkdir(dirname(path), { recursive: true })
  tempCounter += 1
  const temp = `${path}.${process.pid}.${tempCounter}.tmp`
  await writeFile(temp, `${JSON.stringify(store)}\n`, 'utf8')
  await rename(temp, path)
}

/**
 * Queue one read-modify-write so two tabs opening files at once cannot lose an
 * update.
 * @template T
 * @param {(store: {version: number, roots: Record<string, any[]>}) => T | Promise<T>} change
 * @param {string} [directory]
 * @returns {Promise<T>}
 */
function mutate(change, directory) {
  const run = async () => {
    const store = await readStore(directory)
    const result = await change(store)
    pruneRoots(store)
    await writeStore(store, directory)
    return result
  }
  const next = writeQueue.then(run, run)
  // Keep the queue alive even when one caller fails.
  writeQueue = next.then(() => undefined, () => undefined)
  return next
}

/** @param {{version: number, roots: Record<string, any[]>}} store */
function pruneRoots(store) {
  const names = Object.keys(store.roots)
  if (names.length <= MAX_ROOTS) return
  const newest = (name) => {
    const list = Array.isArray(store.roots[name]) ? store.roots[name] : []
    return list.length === 0 ? 0 : Number(list[0].at) || 0
  }
  names.sort((a, b) => newest(b) - newest(a))
  for (const stale of names.slice(MAX_ROOTS)) delete store.roots[stale]
}

/**
 * A browser-supplied path must be a plain workspace-relative path: absolute
 * paths, `..` segments and empty names are refused, so the panel cannot use the
 * list to read outside the workspace.
 * @param {unknown} value
 * @returns {string | null}
 */
function cleanFile(value) {
  if (typeof value !== 'string') return null
  const text = value.trim().replaceAll('\\', '/')
  if (text === '' || text.length > MAX_FILE) return null
  if (text.startsWith('/') || /^[A-Za-z]:/.test(text)) return null
  for (const segment of text.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return null
  }
  return text
}

/** @param {unknown} value @param {number} max @returns {string} */
function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

/**
 * @param {unknown} entry
 * @returns {{file: string, line: number, name: string, fqcn: string, kind: string} | null}
 */
function normalise(entry) {
  if (entry === null || typeof entry !== 'object') return null
  const file = cleanFile(/** @type {any} */ (entry).file)
  if (file === null) return null
  const line = Number.isInteger(/** @type {any} */ (entry).line) && /** @type {any} */ (entry).line > 0
    ? Math.min(/** @type {any} */ (entry).line, 10_000_000)
    : 1
  return {
    file,
    line,
    name: cleanText(/** @type {any} */ (entry).name, 200),
    fqcn: cleanText(/** @type {any} */ (entry).fqcn, 400),
    kind: cleanText(/** @type {any} */ (entry).kind, 32),
  }
}

/**
 * The workspace's recent files, newest first.
 * @param {string} root absolute workspace root
 * @param {{limit?: number, directory?: string}} [options]
 */
export async function listRecent(root, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, PER_ROOT) : PER_ROOT
  const store = await readStore(options.directory)
  const list = Array.isArray(store.roots[String(root)]) ? store.roots[String(root)] : []
  return { root: String(root), entries: list.slice(0, limit) }
}

/**
 * Record one open: move the file to the top, drop a stale twin, keep the list
 * capped. Returns the stored entry (`null` when the payload is not a file path).
 * @param {string} root absolute workspace root
 * @param {unknown} entry
 * @param {{directory?: string}} [options]
 */
export async function touchRecent(root, entry, options = {}) {
  const clean = normalise(entry)
  if (clean === null) return null
  const key = String(root)
  return mutate((store) => {
    const list = Array.isArray(store.roots[key]) ? store.roots[key] : []
    // Windows paths compare case-insensitively; the panel may hand over
    // `Foo.java` after a rename that only changed its case.
    const at = list.findIndex((item) => String(item.file).toLowerCase() === clean.file.toLowerCase())
    if (at !== -1) list.splice(at, 1)
    const saved = { ...clean, at: Date.now() }
    list.unshift(saved)
    store.roots[key] = list.slice(0, PER_ROOT)
    return saved
  }, options.directory)
}

/**
 * Forget one workspace's history. Used by tests and by a future "clear" action.
 * @param {string} root
 * @param {{directory?: string}} [options]
 */
export async function forgetRecent(root, options = {}) {
  const key = String(root)
  return mutate((store) => {
    const existed = Array.isArray(store.roots[key])
    delete store.roots[key]
    return existed
  }, options.directory)
}
