/**
 * Java type index: walk, parse, remember, match.
 *
 * The panel needs IDEA's Ctrl+N behaviour — type a class name, get the class,
 * wherever it lives under the workspace — but DSH's `lsp` seam exposes only the
 * four position queries and no workspace/symbol request, so the index has to
 * live here.
 *
 * The model follows IDEA's, on a smaller scale:
 * - `collect()` lists the `.java` files under a root with their mtime/size; a
 *   file whose stamp did not change is never parsed again.
 * - A build parses only the changed files, drops the ones that disappeared and
 *   persists the result under `%LOCALAPPDATA%`, so the next start loads instead
 *   of rebuilding.
 * - Roots are started as soon as the plugin activates (`warm()`), so the first
 *   launch spends its time in the background instead of on the first query.
 * - A recursive directory watcher patches single files (`touch()`) while the
 *   user edits; when the platform refuses a recursive watch, a slow poll
 *   reconciles the whole root instead.
 * - There is no "are you sure" step and no file cap in the index: the index
 *   fills in the background and the last complete index keeps answering.
 */
import { createHash } from 'node:crypto'
import { watch } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'

/**
 * The Java parser is a normal dependency, so the plugin manager (or a manual
 * `npm install`) puts it here before the host half ever loads. It can still be
 * absent — someone unzips the repository and installs the folder by hand — and a
 * hard import error would then take the whole plugin down instead of degrading.
 * So it is probed once, and `HAS_JAVA_PARSER` lets the panel say which mode it is
 * in rather than silently ranking fewer declarations.
 * @type {((source: string) => any) | null}
 */
let parseJava = null
try {
  const module = await import('java-parser')
  parseJava = typeof module.parse === 'function' ? module.parse : null
} catch {
  parseJava = null
}

/** Whether declaration extraction is exact (AST) or regex-only. */
export const HAS_JAVA_PARSER = parseJava !== null

/** Directories whose Java sources are build output or third-party code. */
/**
 * Directories the panel never walks. Exported so the text search in
 * `lib/text.js` skips exactly what the declaration index skips — one skip list,
 * two walkers.
 */
export const SKIP_DIRS = new Set([
  '.git', '.idea', '.gradle', '.settings', '.vscode',
  'node_modules', 'target', 'build', 'out', 'dist', 'bin', 'obj',
  'generated', 'generated-sources', 'generated-test-sources',
])

/**
 * A runaway guard for a root pointed at a whole disk. IDEA would index it too,
 * only slower; this number is high enough for real monorepos and low enough
 * that a typo cannot exhaust memory.
 */
const MAX_FILES = 400000

/**
 * Declaration rules. `java-parser` wraps the real declarations in umbrella
 * rules (`classDeclaration` guards `normalClassDeclaration` and
 * `enumDeclaration`; `interfaceDeclaration` guards the two interface forms), so
 * both layers are listed: an umbrella still names one user-visible type.
 */
const DECLARATIONS = new Set([
  'classDeclaration',
  'interfaceDeclaration',
  'normalClassDeclaration',
  'normalInterfaceDeclaration',
  'annotationInterfaceDeclaration',
  'annotationTypeDeclaration',
  'enumDeclaration',
  'recordDeclaration',
])

/**
 * Bumped when the entry shape changes so an older cache cannot be read back as
 * if it had the new fields. Version 2 added `supertypes`.
 */
const CACHE_VERSION = 2

/**
 * Guards for the subtype walk: a pathological diamond cannot turn one click into
 * a full-graph flood, and the panel is told when the list was cut.
 */
const HIERARCHY_MAX_SUBTYPES = 500
const HIERARCHY_MAX_DEPTH = 16

/**
 * @typedef {object} TypeEntry
 * @property {string} name - simple name, e.g. `OrderService`.
 * @property {string} kind - class | interface | enum | annotation | record.
 * @property {string} fqcn - package plus the enclosing type chain plus `name`.
 * @property {string[]} nesting - enclosing type names, outermost first.
 * @property {string} package - declared package, empty for the default package.
 * @property {string} file - path relative to the index root, posix separators.
 * @property {number} line - 1-based line of the declaration.
 * @property {string[]} modifiers - declared modifiers such as `public`, `final`.
 * @property {string[]} supertypes - names from `extends` / `implements`, as
 *   written (generic arguments and annotations stripped, `permits` ignored).
 * @property {string} via - `ast` when java-parser read the file, `regex` on fallback.
 */

/** @param {any} node @param {string} name */
function childrenNamed(node, name) {
  const found = []
  for (const [key, value] of Object.entries(node ?? {})) {
    if (key === 'location' || key === 'tokenType' || key === 'tokenTypeIdx') continue
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === 'object' && item.name === name) found.push(item)
      }
    } else if (value && typeof value === 'object' && value.name === name) {
      found.push(value)
    }
  }
  return found
}

/**
 * Every child value worth walking: named CST rules and terminal tokens (which
 * carry `image` but no `name`).
 * @param {any} node
 * @returns {any[]}
 */
function rawChildren(node) {
  /** @type {any[]} */
  const found = []
  const visitValue = (value) => {
    if (Array.isArray(value)) {
      for (const item of value) visitValue(item)
      return
    }
    if (value === null || typeof value !== 'object') return
    if (typeof value.name === 'string') {
      if (value.name !== 'location') found.push(value)
      return
    }
    if (typeof value.image === 'string') {
      found.push(value)
      return
    }
    // Plain containers (`children` of a CST node) hold the named rules.
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'location' || key === 'tokenType' || key === 'tokenTypeIdx') continue
      visitValue(inner)
    }
  }
  for (const [key, value] of Object.entries(node ?? {})) {
    if (key === 'location' || key === 'tokenType' || key === 'tokenTypeIdx') continue
    visitValue(value)
  }
  return found
}

/** @param {any} node */
function childNodes(node) {
  return rawChildren(node).filter((child) => typeof child.name === 'string')
}

/**
 * The text of a CST node: its own `image`, else the first token image below it.
 * java-parser builds rule nodes that wrap a terminal token (`typeIdentifier`
 * holds an `Identifier` child), so `image` is rarely on the rule itself.
 * @param {any} node
 * @returns {string}
 */
function tokenImage(node) {
  if (typeof node?.image === 'string') return node.image
  for (const child of rawChildren(node)) {
    const image = tokenImage(child)
    if (image !== '') return image
  }
  return ''
}

/**
 * Find the first `typeIdentifier` inside `node`, without crossing into a nested
 * declaration (whose name belongs to that declaration).
 * @param {any} node
 * @param {boolean} [enterRoot]
 * @returns {string}
 */
function typeName(node, enterRoot = false) {
  const queue = enterRoot ? [node] : childNodes(node)
  while (queue.length > 0) {
    const current = /** @type {any} */ (queue.shift())
    if (current.name === 'typeIdentifier') return tokenImage(current)
    if (DECLARATIONS.has(current.name) && current !== node) continue
    queue.push(...childNodes(current))
  }
  return ''
}

/**
 * Resolve one `extends` / `implements` name to an indexed declaration.
 *
 * Java imports are not part of the model, so resolution is deliberately
 * conservative: an exact fully-qualified match, then the owner's own package,
 * then a single candidate for a simple name. Ambiguity returns `null`, which the
 * caller reports as "not in this workspace" instead of drawing a wrong edge.
 * @param {string} name
 * @param {TypeEntry} owner
 * @param {Map<string, TypeEntry>} byFqcn
 * @param {Map<string, TypeEntry[]>} bySimple
 * @returns {TypeEntry | null}
 */
function resolveSupertypeName(name, owner, byFqcn, bySimple) {
  const dotted = String(name).trim()
  if (dotted === '') return null
  const lower = dotted.toLowerCase()
  const exact = byFqcn.get(lower)
  if (exact !== undefined) return exact
  const simple = lower.includes('.') ? lower.split('.').pop() : lower
  const candidates = bySimple.get(simple) ?? []
  if (candidates.length === 0) return null
  if (lower.includes('.')) {
    const packageName = String(owner.package ?? '').toLowerCase()
    const samePackage = packageName === ''
      ? candidates
      : candidates.filter((entry) => String(entry.package ?? '').toLowerCase() === packageName)
    return samePackage.length === 1 ? samePackage[0] : null
  }
  if (candidates.length === 1) return candidates[0]
  const samePackage = candidates.filter((entry) => entry.package === owner.package)
  if (samePackage.length === 1) return samePackage[0]
  const topLevel = samePackage.filter((entry) => entry.nesting.length === 0)
  return topLevel.length === 1 ? topLevel[0] : null
}

/**
 * The qualified name a type rule spells, with generic arguments and annotations
 * removed: `java.util.List<Foo>` becomes `java.util.List`.
 *
 * Tokens are grouped by type in the CST (`Identifier` siblings then `Dot`), so
 * their source offsets order them: the name is rebuilt in source order and the
 * generic `<>` depth drops everything a type argument holds.
 * @param {any} node
 * @returns {string}
 */
function qualifiedTypeName(node) {
  /** @type {Array<{ at: number, text: string }>} */
  const parts = []
  let depth = 0
  const walk = (current) => {
    for (const child of rawChildren(current)) {
      if (typeof child.image === 'string') {
        const token = child.tokenType?.name ?? null
        if (token === 'Less') {
          depth += 1
          continue
        }
        if (token === 'Greater') {
          if (depth > 0) depth -= 1
          continue
        }
        if (depth > 0) continue
        if (token === 'Identifier') {
          parts.push({ at: Number(child.location?.startOffset ?? 0), text: child.image })
        }
        continue
      }
      // Annotations decorate the type, they are not part of its name.
      if (typeof child.name === 'string' && /annotation/i.test(child.name)) continue
      walk(child)
    }
  }
  walk(node)
  parts.sort((left, right) => left.at - right.at)
  return parts.map((part) => part.text).join('.')
}

/**
 * The `extends` / `implements` names of one declaration, in source order.
 * `java-parser` keeps each clause in its own rule: `classExtends`,
 * `classImplements` (also used by enums and records) and `interfaceExtends`.
 * `permits` is deliberately skipped — a permitted subclass is a real subtype,
 * but listing it as a supertype would invert the edge.
 * @param {any} shape
 * @param {string} kind
 * @returns {string[]}
 */
function supertypeNames(shape, kind) {
  /** @type {string[]} */
  const names = []
  const children = childNodes(shape)
  const collect = (ruleName) => {
    const clause = children.find((child) => child.name === ruleName)
    if (clause === undefined) return
    // Each clause holds one `classType` or a list of `interfaceType`; the list
    // wrapper itself has no name of its own, so walk it for the type items.
    const queue = childNodes(clause)
    while (queue.length > 0) {
      const node = /** @type {any} */ (queue.shift())
      if (typeof node.tokenType !== 'undefined') continue
      if (node.name === 'classType' || node.name === 'interfaceType') {
        const name = qualifiedTypeName(node)
        if (name !== '') names.push(name)
        continue
      }
      queue.push(...childNodes(node))
    }
  }
  if (kind === 'class') {
    collect('classExtends')
    collect('classImplements')
  } else if (kind === 'interface') {
    collect('interfaceExtends')
  } else if (kind === 'enum' || kind === 'record') {
    collect('classImplements')
  }
  return [...new Set(names)]
}

/**
 * Read `extends` / `implements` names straight from source text, for the regex
 * fallback and for cheap hierarchy edges on files java-parser rejected.
 * @param {string} head - source from the declaration keyword onward.
 * @returns {string[]}
 */
function regexSupertypes(head) {
  const text = head
    .replace(/<[^<>]*(?:<[^<>]*>[^<>]*)*>/g, ' ')
    .replace(/@[\w$.]+(?:\s*\([^()]*\))?/g, ' ')
    .replace(/\([^()]*\)/g, ' ')
  /** @type {string[]} */
  const names = []
  const collect = (clause) => {
    for (const piece of clause.split(',')) {
      const name = piece.trim()
      if (/^[\w$.]+$/.test(name)) names.push(name)
    }
  }
  const extended = /\bextends\s+([^;{}]*?)(?=\bimplements\b|\bpermits\b|$)/.exec(text)
  if (extended !== null) collect(extended[1])
  const implemented = /\bimplements\s+([^;{}]*?)(?=\bpermits\b|$)/.exec(text)
  if (implemented !== null) collect(implemented[1])
  return [...new Set(names)]
}

/** The modifiers declared on a declaration node, in source order. */
function modifiersOf(node) {
  /** @type {string[]} */
  const out = []
  for (const child of childNodes(node)) {
    if (!/Modifier$/.test(child.name)) continue
    const image = tokenImage(child)
    if (image !== '') out.push(image)
  }
  return out
}

/** The body rule of a declaration (`classBody`, `enumBody`, ...). */
function bodyOf(node) {
  const queue = childNodes(node)
  while (queue.length > 0) {
    const current = /** @type {any} */ (queue.shift())
    if (/Body$/.test(current.name)) return current
    // A nested declaration owns its own body; keep looking at this level only.
    if (DECLARATIONS.has(current.name)) continue
    queue.push(...childNodes(current))
  }
  return null
}

/**
 * User-facing kind for a declaration rule. `java-parser` wraps the real
 * declarations (`normalClassDeclaration`, `annotationInterfaceDeclaration`, ...)
 * inside umbrella rules, so the wrapper names are normalized away.
 * @param {string} ruleName
 */
function kindOf(ruleName) {
  const base = ruleName.replace(/Declaration$/, '')
  if (base === 'normalClass') return 'class'
  if (base === 'normalInterface') return 'interface'
  if (base === 'annotationInterface' || base === 'annotationType') return 'annotation'
  return base
}

/**
 * Visit one declaration, record it, then visit the declarations nested in its
 * body. `classDeclaration` sometimes wraps `enumDeclaration`; the wrapper and
 * the inner rule describe the same type, so the inner rule decides the kind.
 * @param {any} node
 * @param {TypeEntry[]} out
 * @param {string[]} nesting
 * @param {string} packageName
 * @param {string} file
 */
function visitDeclaration(node, out, nesting, packageName, file) {
  let shape = node
  for (;;) {
    const inner = childNodes(shape).find((child) => DECLARATIONS.has(child.name))
    if (inner === undefined) break
    shape = inner
  }
  const name = typeName(shape, true)
  if (name === '') return
  const kind = kindOf(shape.name)
  const line = shape.location?.startLine ?? node.location?.startLine ?? 0
  /** @type {TypeEntry} */
  const entry = {
    name,
    kind,
    fqcn: [...(packageName === '' ? [] : [packageName]), ...nesting, name].join('.'),
    nesting: [...nesting],
    package: packageName,
    file,
    line,
    modifiers: [...new Set([...modifiersOf(node), ...modifiersOf(shape)])],
    supertypes: supertypeNames(shape, kind),
    via: 'ast',
  }
  out.push(entry)
  const body = bodyOf(shape)
  if (body !== null) visitBody(body, out, [...nesting, name], packageName, file)
}

/**
 * Find the declarations inside a body without descending into the bodies of the
 * declarations already found (their own visit does that).
 * @param {any} body
 * @param {TypeEntry[]} out
 * @param {string[]} nesting
 * @param {string} packageName
 * @param {string} file
 */
function visitBody(body, out, nesting, packageName, file) {
  const queue = childNodes(body)
  while (queue.length > 0) {
    const node = /** @type {any} */ (queue.shift())
    if (DECLARATIONS.has(node.name)) {
      visitDeclaration(node, out, nesting, packageName, file)
      continue
    }
    queue.push(...childNodes(node))
  }
}

/** Fallback extraction for files java-parser rejects. */
function extractByRegex(source, packageName) {
  /** @type {TypeEntry[]} */
  const out = []
  const pattern = /(?:^|\n)\s*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed|strictfp)\s+)*(class|interface|enum|record|@interface)\s+(\w+)/g
  for (const match of source.matchAll(pattern)) {
    const keyword = match[1] === '@interface' ? 'annotation' : match[1]
    const name = match[2]
    const line = source.slice(0, match.index ?? 0).split('\n').length
    const head = source.slice(match.index ?? 0, (match.index ?? 0) + 800)
    const cut = head.indexOf('{')
    out.push({
      name,
      kind: keyword,
      fqcn: packageName === '' ? name : `${packageName}.${name}`,
      nesting: [],
      package: packageName,
      file: '',
      line,
      modifiers: [],
      supertypes: regexSupertypes(cut >= 0 ? head.slice(0, cut) : head),
      via: 'regex',
    })
  }
  return out
}

/**
 * Parse one Java source file into type entries.
 * @param {string} source
 * @returns {{ entries: TypeEntry[], failed: boolean }}
 */
export function extract(source) {
  const packageName = /^\s*package\s+([\w.]+)\s*;/m.exec(source)?.[1] ?? ''
  if (parseJava === null) {
    // No parser installed: the regex table still finds every top-level type, it
    // just cannot tell nested ones apart. `failed` stays false because nothing
    // went wrong — the mode is reported by `/env/check` instead.
    return { entries: extractByRegex(source, packageName), failed: false }
  }
  try {
    const cst = parseJava(source)
    /** @type {TypeEntry[]} */
    const entries = []
    const queue = [cst]
    while (queue.length > 0) {
      const node = /** @type {any} */ (queue.shift())
      if (node !== cst && DECLARATIONS.has(node.name)) {
        visitDeclaration(node, entries, [], packageName, '')
        continue
      }
      queue.push(...childNodes(node))
    }
    return { entries, failed: false }
  } catch {
    return { entries: extractByRegex(source, packageName), failed: true }
  }
}

/**
 * List the Java files under `root` with what the incremental check needs.
 * @param {string} root
 * @param {number} [limit] - files to walk before giving up on the rest.
 * @returns {Promise<{ files: Array<{ rel: string, mtimeMs: number, size: number }>, truncated: boolean, total: number, ms: number }>}
 */
export async function collect(root, limit = MAX_FILES) {
  const started = Date.now()
  /** @type {Array<{ rel: string, mtimeMs: number, size: number }>} */
  const files = []
  let truncated = false
  let skipped = 0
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
      if (!entry.isFile() || !entry.name.endsWith('.java')) continue
      // Past the cap only count, so the panel can say "indexed 400,000 of N".
      if (truncated) {
        skipped += 1
        continue
      }
      let info
      try {
        info = await stat(full)
      } catch {
        continue
      }
      files.push({ rel: relative(root, full).split(sep).join('/'), mtimeMs: info.mtimeMs, size: info.size })
      if (files.length >= limit) truncated = true
    }
  }
  return { files, truncated, total: files.length + skipped, ms: Date.now() - started }
}

/**
 * List every file under `root`, for "Go to File".
 *
 * No `stat` here on purpose: the panel only needs the path, and a language dump
 * can hold hundreds of thousands of files, so a bare walk keeps the query cheap.
 *
 * @param {string} root
 * @param {number} [limit] - files to walk before giving up on the rest.
 * @returns {Promise<{ files: string[], truncated: boolean, ms: number }>}
 */
export async function listPaths(root, limit = MAX_FILES) {
  const started = Date.now()
  /** @type {string[]} */
  const files = []
  let truncated = false
  const stack = [root]
  while (stack.length > 0 && !truncated) {
    const dir = /** @type {string} */ (stack.pop())
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(join(dir, entry.name))
        continue
      }
      if (!entry.isFile()) continue
      files.push(relative(root, join(dir, entry.name)).split(sep).join('/'))
      if (files.length >= limit) {
        truncated = true
        break
      }
    }
  }
  return { files, truncated, ms: Date.now() - started }
}

/** Where the persisted indexes live. */
function cacheDir() {
  const base = process.env.LOCALAPPDATA || process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
  return join(base, 'dsh-idea-plugin', 'index')
}

/** @param {string} root */
export function cachePath(root, directory = cacheDir()) {
  const digest = createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 16)
  return join(directory, `${digest}.json`)
}

/**
 * Split a name, a path or a package into lower-case words: camel humps,
 * separators and digits all start a new word, the way IDEA treats identifiers.
 * @param {string} text
 * @returns {string[]}
 */
export function identifierWords(text) {
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter((word) => word !== '')
    .map((word) => word.toLowerCase())
}

/**
 * Match `tokenWords` as an ordered run of words inside `hayWords`.
 * @param {string[]} tokenWords
 * @param {string[]} hayWords
 * @param {number} from
 * @returns {number} index after the last matched word, or -1.
 */
function matchWordRun(tokenWords, hayWords, from) {
  let at = from
  for (let index = 0; index < tokenWords.length; index += 1) {
    const token = tokenWords[index]
    const last = index === tokenWords.length - 1
    let found = -1
    for (let cursor = at; cursor < hayWords.length; cursor += 1) {
      const word = hayWords[cursor]
      if (word === token || word.startsWith(token) || (last && word.endsWith(token))) {
        found = cursor
        break
      }
    }
    if (found < 0) return -1
    at = found + 1
  }
  return at
}

/**
 * Score one declaration against a query with the IDEA feel.
 *
 * The haystack is the class name, the qualified name and the file path, because
 * IDEA's "Go to Class" matches a path-qualified pattern too: `Shop-CommerceOrder`
 * finds `com.shop.../order/CommerceOrder...` even though no single identifier
 * contains that string. `-`, `_`, `.`, `/` and `*` are treated as token breaks,
 * and matching ignores case.
 *
 * @param {{ name: string, fqcn: string, file?: string }} entry
 * @param {string} query
 * @returns {number | null}
 */
export function scoreMatch(entry, query) {
  const needle = query.trim()
  if (needle === '') return 0
  const name = String(entry.name ?? '')
  const fqcn = String(entry.fqcn ?? '')
  const file = String(entry.file ?? '')
  const simple = name.toLowerCase()
  const down = needle.toLowerCase().replace(/[*]/g, '').trim()
  if (down === '') return 0

  if (simple === down) return 1000
  if (simple.startsWith(down)) return 900 - Math.min(simple.length - down.length, 80)
  const simpleWords = identifierWords(name)
  const boundary = down.includes(simple) || simpleWords.some((word) => word.startsWith(down) || word === down)
  if (simple.includes(down)) return (boundary ? 820 : 760) - Math.min(simple.indexOf(down), 80)

  // Separator-insensitive containment. A copy-pasted path (`Shop-CommerceOrder`)
  // or a space-separated pair (`shop commerceorder`) must find `…/shop/CommerceOrder`,
  // even though no single identifier contains the typed string.
  const compactName = simple.replace(/[^a-z0-9]+/g, '')
  const compactNeedle = down.replace(/[^a-z0-9]+/g, '')
  const compactHay = `${compactName}\u0000${fqcn.toLowerCase().replace(/[^a-z0-9]+/g, '')}\u0000${file.toLowerCase().replace(/[^a-z0-9]+/g, '')}`
  if (compactNeedle.length >= 3) {
    if (compactName.includes(compactNeedle)) return 800
    const at = compactHay.indexOf(compactNeedle)
    if (at >= 0) return 790 - Math.min(Math.floor(at / 24), 40)
  }

  // Token matching over name + qualified name + path.
  const hayWords = [...identifierWords(name), ...identifierWords(fqcn), ...identifierWords(file)]
  const tokens = needle.split(/[\s\-_./\\]+/).filter((token) => token.replace(/[*]/g, '') !== '')
  if (tokens.length > 0) {
    let cursor = 0
    let matched = 0
    for (const token of tokens) {
      const words = identifierWords(token.replace(/[*]/g, ''))
      if (words.length === 0) continue
      const next = matchWordRun(words, hayWords, cursor)
      if (next < 0) {
        cursor = -1
        break
      }
      matched += words.length
      cursor = next
    }
    if (cursor >= 0) {
      // Multi-token queries are specific, so they outrank a plain substring.
      return 700 - Math.min(matched * 2, 60) + Math.min(tokens.length * 20, 60)
    }
    // Same tokens, but searched separator-free: `shop commerceorder` still finds
    // `…/shop/CommerceOrder.java` even though `commerceorder` is two humps.
    if (tokens.length >= 2) {
      let from = 0
      let ok = true
      for (const token of tokens) {
        const piece = token.replace(/[^a-zA-Z0-9]+/g, '').toLowerCase()
        if (piece.length < 2) continue
        const hit = compactHay.indexOf(piece, from)
        if (hit < 0) { ok = false; break }
        from = hit + piece.length
      }
      if (ok) return 680 - Math.min(tokens.length * 4, 40)
    }
  }

  // Camel-hump initials: `AB` finds `AbstractBuilder`.
  const humps = name.replace(/[^A-Z]/g, '').toLowerCase()
  if (humps.length > 0 && humps.startsWith(down)) return 650

  // Ordered character subsequence over the simple name.
  let at = 0
  let gaps = 0
  for (const char of down) {
    const next = simple.indexOf(char, at)
    if (next === -1) {
      const qualified = fqcn.toLowerCase()
      if (qualified.includes(down)) return 400
      if (file.toLowerCase().includes(down)) return 380
      return null
    }
    gaps += next - at
    at = next + 1
  }
  return 500 - Math.min(gaps, 200)
}

/**
 * Score one project file against a query, for "Go to File".
 *
 * IDEA matches the file name first and the path second: `UserController` should
 * find `.../controller/UserController.java` before every file whose directory
 * happens to contain the word. The same token rules as {@link scoreMatch} apply,
 * so `service/order` narrows by path without a leading wildcard.
 *
 * @param {string} rel - path relative to the project root, `/` separated.
 * @param {string} query
 * @returns {number | null}
 */
export function scoreFileMatch(rel, query) {
  const needle = query.trim()
  if (needle === '') return 0
  const down = needle.toLowerCase().replace(/[*]/g, '').trim()
  if (down === '') return 0
  const lower = rel.toLowerCase()
  const slash = lower.lastIndexOf('/')
  const base = slash === -1 ? lower : lower.slice(slash + 1)
  const directory = slash === -1 ? '' : lower.slice(0, slash)
  const stem = base.replace(/\.[a-z0-9]+$/, '')

  // Cheap gate first: most paths cannot even spell the query in order, and on a
  // language dump with a million files that check is what keeps typing cheap.
  let gate = 0
  const compact = down.replace(/[\s\-_./\\]+/g, '')
  for (const char of compact) {
    const next = lower.indexOf(char, gate)
    if (next === -1) return null
    gate = next + 1
  }

  if (base === down) return 1000
  if (stem === down) return 980
  if (base.startsWith(down)) return 900 - Math.min(base.length - down.length, 80)
  if (stem.startsWith(down)) return 880 - Math.min(stem.length - down.length, 80)

  const baseWords = identifierWords(base)
  const boundary = baseWords.some((word) => word.startsWith(down) || word === down)
  if (base.includes(down)) return (boundary ? 820 : 780) - Math.min(base.indexOf(down), 80)

  const tokens = needle.split(/[\s\-_./\\]+/).filter((token) => token.replace(/[*]/g, '') !== '')
  if (tokens.length > 0) {
    const hayWords = identifierWords(rel)
    let cursor = 0
    let matched = 0
    for (const token of tokens) {
      const words = identifierWords(token.replace(/[*]/g, ''))
      if (words.length === 0) continue
      const next = matchWordRun(words, hayWords, cursor)
      if (next < 0) {
        cursor = -1
        break
      }
      matched += words.length
      cursor = next
    }
    if (cursor >= 0) return 700 - Math.min(matched * 2, 60) + Math.min(tokens.length * 20, 60)
  }

  if (directory.includes(down)) return 600 - Math.min(directory.indexOf(down), 60)

  // A path that merely walks the query's characters in order still counts.
  let at = 0
  let gaps = 0
  for (const char of down) {
    const next = lower.indexOf(char, at)
    if (next === -1) return null
    gaps += next - at
    at = next + 1
  }
  return 400 - Math.min(gaps, 200)
}

/**
 * Build and query indexes per root.
 * @param {{ ctx?: any, cacheDirectory?: string, maxFiles?: number }} [options]
 */
export function createIndexer(options = {}) {
  const directory = options.cacheDirectory ?? cacheDir()
  /** Cache file for one root, inside this indexer's directory. */
  const fileOf = (root) => cachePath(root, directory)
  const maxFiles = Number.isFinite(options.maxFiles) ? Number(options.maxFiles) : MAX_FILES
  /**
   * How many roots `warm()` re-indexes on start. Warming is a convenience, not a
   * promise to rebuild every project the user has ever opened.
   */
  const MAX_WARM_ROOTS = 3
  /**
   * Recent directory listings, so typing does not re-stat a big tree on every
   * keystroke: a scan is reused for a moment before it is taken again.
   * @type {Map<string, { at: number, listed: { files: Array<{ rel: string, mtimeMs: number, size: number }>, truncated: boolean, ms: number } }>}
   */
  const scans = new Map()
  /**
   * All-file listings for "Go to File", also reused for a moment per root.
   * @type {Map<string, { at: number, listed: { files: string[], truncated: boolean, ms: number } }>}
   */
  const fileScans = new Map()
  const SCAN_TTL_MS = 5000
  /**
   * A file listing costs a full tree walk on a language dump, so it is written
   * next to the language cache and reused across restarts; while a walk runs the
   * previous listing keeps answering, IDEA lists files the same way.
   */
  const FILE_SCAN_TTL_MS = 60000

  /** @param {string} root */
  function fileListPath(root) {
    return join(directory, `${createHash('sha1').update(root.toLowerCase()).digest('hex').slice(0, 16)}.files.json`)
  }

  /**
   * @param {string} root
   * @param {boolean} [force]
   */
  async function scanFiles(root, force = false) {
    const cached = fileScans.get(root)
    if (!force && cached !== undefined) {
      const age = Date.now() - cached.at
      if (age < FILE_SCAN_TTL_MS) return cached.listed
      if (cached.refreshing !== true) {
        cached.refreshing = true
        void refreshFileList(root)
      }
      return cached.listed
    }
    if (!force) {
      try {
        const parsed = JSON.parse(await readFile(fileListPath(root), 'utf8'))
        if (Array.isArray(parsed?.files)) {
          const listed = { files: parsed.files, truncated: parsed.truncated === true, ms: 0 }
          fileScans.set(root, { at: Number(parsed.builtAt) || 0, listed, refreshing: false })
          if (Date.now() - (Number(parsed.builtAt) || 0) >= FILE_SCAN_TTL_MS) void refreshFileList(root)
          return listed
        }
      } catch {
        // No listing on disk yet: walk below.
      }
    }
    return refreshFileList(root)
  }

  /** @param {string} root */
  async function refreshFileList(root) {
    const listed = await listPaths(root, maxFiles)
    fileScans.set(root, { at: Date.now(), listed, refreshing: false })
    void persistFileList(root, listed)
    return listed
  }

  /**
   * @param {string} root
   * @param {{ files: string[], truncated: boolean }} listed
   */
  async function persistFileList(root, listed) {
    try {
      await mkdir(directory, { recursive: true })
      const temporary = `${fileListPath(root)}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify({ version: 1, root, builtAt: Date.now(), files: listed.files, truncated: listed.truncated }), 'utf8')
      await rename(temporary, fileListPath(root))
    } catch {
      // A read-only profile still gets a working in-memory listing.
    }
  }

  /**
   * One watcher per started root: the recursive watcher patches single files,
   * and `poll` is the fallback when the platform refuses a recursive watch.
   * @type {Map<string, { watcher: any, timer: any, poll: any, pending: Set<string>, saves: any }>}
   */
  const watches = new Map()
  const WATCH_DEBOUNCE_MS = 400
  /** A slow reconcile, only for roots where a watcher could not be installed. */
  const POLL_MS = 30000

  /** @param {string} root @param {boolean} [force] */
  async function scan(root, force = false) {
    const cached = scans.get(root)
    if (!force && cached !== undefined && Date.now() - cached.at < SCAN_TTL_MS) return cached.listed
    const listed = await collect(root, maxFiles)
    scans.set(root, { at: Date.now(), listed })
    return listed
  }
  /**
   * @type {Map<string, {
   *   state: 'idle' | 'building' | 'ready' | 'error',
   *   files: Map<string, { mtimeMs: number, size: number }>,
   *   entries: TypeEntry[],
   *   progress: number,
   *   failed: number,
   *   startedAt: number,
   *   finishedAt: number,
   *   error: string,
   *   truncated: boolean,
   * }>}
   */
  const indexes = new Map()

  /** @param {string} root */
  function slot(root) {
    let state = indexes.get(root)
    if (state === undefined) {
      state = {
        state: 'idle', files: new Map(), entries: [], progress: 0, failed: 0,
        startedAt: 0, finishedAt: 0, error: '', truncated: false, totalFiles: 0,
      }
      indexes.set(root, state)
    }
    return state
  }

  /** @param {string} root */
  async function loadCache(root) {
    const state = slot(root)
    try {
      const raw = await readFile(fileOf(root), 'utf8')
      const data = JSON.parse(raw)
      if (data.version !== CACHE_VERSION || data.root !== root) return
      state.files = new Map(Object.entries(data.files ?? {}))
      state.entries = Array.isArray(data.entries) ? data.entries : []
      state.state = 'ready'
      state.finishedAt = data.builtAt ?? 0
    } catch {
      // No usable cache: first query builds it.
    }
  }

  /** @param {string} root */
  async function persist(root) {
    const state = slot(root)
    const payload = {
      version: CACHE_VERSION,
      root,
      builtAt: Date.now(),
      files: Object.fromEntries(state.files),
      entries: state.entries,
    }
    try {
      await mkdir(dirname(fileOf(root)), { recursive: true })
      const temporary = `${fileOf(root)}.${process.pid}.tmp`
      await writeFile(temporary, JSON.stringify(payload), 'utf8')
      await rename(temporary, fileOf(root))
    } catch {
      // A read-only profile still gets a working in-memory index.
    }
  }

  /**
   * Parse the changed files, drop vanished ones, then persist.
   * @param {string} root
   * @param {Array<{ rel: string, mtimeMs: number, size: number }>} files
   */
  async function build(root, files) {
    const state = slot(root)
    state.state = 'building'
    state.progress = 0
    state.failed = 0
    state.startedAt = Date.now()
    const seen = new Set(files.map((file) => file.rel))
    const nextFiles = new Map(files.map((file) => [file.rel, { mtimeMs: file.mtimeMs, size: file.size }]))
    const kept = state.entries.filter((entry) => {
      const current = state.files.get(entry.file)
      const next = nextFiles.get(entry.file)
      return current !== undefined && next !== undefined && current.mtimeMs === next.mtimeMs && current.size === next.size
    })
    const stale = files.filter((file) => {
      const current = state.files.get(file.rel)
      return current === undefined || current.mtimeMs !== file.mtimeMs || current.size !== file.size
    })
    const entries = [...kept]
    for (let at = 0; at < stale.length; at += 1) {
      const file = /** @type {{ rel: string }} */ (stale[at])
      try {
        const source = await readFile(join(root, file.rel), 'utf8')
        const result = extract(source)
        if (result.failed) state.failed += 1
        for (const entry of result.entries) entries.push({ ...entry, file: file.rel })
      } catch {
        state.failed += 1
      }
      state.progress = Math.round(((at + 1) / Math.max(stale.length, 1)) * 100)
      if ((at + 1) % 20 === 0) await new Promise((done) => setImmediate(done))
    }
    // A file that vanished must not keep answering.
    state.entries = entries.filter((entry) => seen.has(entry.file))
    state.files = nextFiles
    state.state = 'ready'
    state.finishedAt = Date.now()
    await persist(root)
    await persistRoots()
  }

  /**
   * Reconcile `root` in the background: load the persisted index, take a fresh
   * listing, and parse only what changed. Never throws to the caller.
   * @param {string} root
   */
  async function start(root) {
    const state = slot(root)
    if (state.state === 'idle') await loadCache(root)
    ensureWatch(root)
    const listed = await scan(root)
    state.truncated = listed.truncated
    state.totalFiles = listed.total
    let current = state.state === 'ready' && state.files.size === listed.files.length
    if (current) {
      for (const file of listed.files) {
        const known = state.files.get(file.rel)
        if (known === undefined || known.mtimeMs !== file.mtimeMs || known.size !== file.size) {
          current = false
          break
        }
      }
    }
    if (!current && state.state !== 'building') {
      void build(root, listed.files).catch((cause) => {
        state.state = 'error'
        state.error = String(cause?.message ?? cause)
      })
    }
    return state
  }

  /**
   * Patch one file in place: the watcher's fast path. Parsing one file is
   * milliseconds, so this does not go through the full build.
   * @param {string} root
   * @param {string} rel
   */
  async function touch(root, rel) {
    const state = slot(root)
    if (state.state !== 'ready') return
    let info = null
    try {
      info = await stat(join(root, rel))
    } catch {
      info = null
    }
    state.entries = state.entries.filter((entry) => entry.file !== rel)
    if (info === null || !rel.endsWith('.java')) state.files.delete(rel)
    else {
      try {
        const result = extract(await readFile(join(root, rel), 'utf8'))
        for (const entry of result.entries) state.entries.push({ ...entry, file: rel })
        state.files.set(rel, { mtimeMs: info.mtimeMs, size: info.size })
      } catch {
        state.files.set(rel, { mtimeMs: info.mtimeMs, size: info.size })
      }
    }
    state.finishedAt = Date.now()
    schedulePersist(root)
  }

  /** Coalesce the saves a burst of edits would otherwise cause. @param {string} root */
  function schedulePersist(root) {
    const control = watches.get(root)
    if (control === undefined) return
    if (control.saves !== null) return
    control.saves = setTimeout(() => {
      control.saves = null
      void persist(root)
    }, 1500)
  }

  /** @param {string} root */
  function ensureWatch(root) {
    if (watches.has(root)) return
    const control = { watcher: null, timer: null, poll: null, pending: new Set(), saves: null }
    watches.set(root, control)
    const flush = () => {
      const rels = [...control.pending]
      control.pending.clear()
      for (const rel of rels) void touch(root, rel)
    }
    const mark = (filename) => {
      if (typeof filename !== 'string') return
      const rel = filename.split(sep).join('/')
      if (!rel.endsWith('.java')) return
      control.pending.add(rel)
      if (control.timer !== null) return
      control.timer = setTimeout(() => {
        control.timer = null
        flush()
      }, WATCH_DEBOUNCE_MS)
    }
    try {
      const watcher = watch(root, { recursive: true }, (_event, filename) => mark(filename))
      watcher.on('error', () => {
        try { watcher.close() } catch { /* already gone */ }
        control.watcher = null
        if (control.poll === null) {
          control.poll = setInterval(() => { void start(root).catch(() => {}) }, POLL_MS)
          control.poll.unref?.()
        }
      })
      // A watcher must not keep a short-lived process (tests, a host reload)
      // alive on its own.
      watcher.unref?.()
      control.watcher = watcher
    } catch {
      control.poll = setInterval(() => { void start(root).catch(() => {}) }, POLL_MS)
      control.poll.unref?.()
    }
  }

  /**
   * Roots this indexer has seen, so a restart can pick them up again. Only the
   * most recent few are kept: warming every project a user ever opened would
   * start several full builds at once on the next launch.
   */
  async function persistRoots() {
    try {
      await mkdir(directory, { recursive: true })
      const recent = [...indexes.keys()].slice(-MAX_WARM_ROOTS)
      await writeFile(join(directory, 'roots.json'), JSON.stringify(recent), 'utf8')
    } catch {
      // A read-only profile still gets a working in-memory index.
    }
  }

  /**
   * Start the roots the indexer indexed before, so enabling the plugin begins
   * the background build instead of waiting for the first query.
   */
  async function warm() {
    let roots = []
    try {
      const raw = await readFile(join(directory, 'roots.json'), 'utf8')
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) roots = parsed.filter((root) => typeof root === 'string')
    } catch {
      return
    }
    for (const root of roots.slice(-MAX_WARM_ROOTS)) void start(root).catch(() => {})
  }

  /**
   * Answer a query. A stale index keeps answering while the reconcile runs;
   * only a root that has never been indexed reports `building` with progress.
   *
   * The page (`offset`/`limit`) and the kind filter are applied after scoring, so
   * `total` is the number of *matching declarations*, not the page length.
   *
   * @param {string} root
   * @param {string} query
   * @param {{ limit?: number, offset?: number, kinds?: string[] }} [options]
   */
  async function search(root, query, options = {}) {
    const state = slot(root)
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit ?? 50)) || 50, 500))
    const offset = Math.max(0, Math.trunc(Number(options.offset ?? 0)) || 0)
    const kinds = Array.isArray(options.kinds) && options.kinds.length > 0
      ? new Set(options.kinds.filter((kind) => typeof kind === 'string' && kind !== ''))
      : null
    if (state.state === 'idle') {
      await loadCache(root)
      ensureWatch(root)
    }
    const listed = await scan(root)
    state.truncated = listed.truncated
    let current = state.state === 'ready' && state.files.size === listed.files.length
    if (current) {
      for (const file of listed.files) {
        const known = state.files.get(file.rel)
        if (known === undefined || known.mtimeMs !== file.mtimeMs || known.size !== file.size) {
          current = false
          break
        }
      }
    }
    if (!current) {
      if (state.state !== 'building') void start(root).catch(() => {})
      if (state.entries.length === 0) {
        return {
          state: 'building', progress: state.progress, files: listed.files.length,
          results: [], total: 0, offset, limit, ms: listed.ms,
        }
      }
    }
    const needle = query.trim()
    const pool = kinds === null ? state.entries : state.entries.filter((entry) => kinds.has(entry.kind))
    const matches = needle === ''
      ? pool.map((entry) => ({ ...entry, score: 0 }))
      : pool
          .map((entry) => ({ entry, score: scoreMatch(entry, needle) }))
          .filter((row) => row.score !== null)
          .sort((left, right) => (right.score ?? 0) - (left.score ?? 0) || left.entry.name.localeCompare(right.entry.name))
          .map((row) => ({ ...row.entry, score: row.score }))
    const total = matches.length
    return {
      state: 'ready',
      root,
      query: needle,
      total,
      declarations: state.entries.length,
      offset,
      limit,
      failed: state.failed,
      truncated: state.truncated,
      totalFiles: state.totalFiles,
      rebuilding: !current,
      results: matches.slice(offset, offset + limit),
      ms: listed.ms,
    }
  }

  /**
   * Report what the index for `root` currently holds, without building it and
   * without walking the tree: the panel polls this while a build runs, so a
   * full `stat` of a large project here would compete with the parser.
   * @param {string} root
   */
  async function status(root) {
    const state = slot(root)
    if (state.state === 'idle') await loadCache(root)
    return {
      state: state.state,
      root,
      files: state.files.size,
      indexed: state.files.size,
      total: state.entries.length,
      failed: state.failed,
      progress: state.progress,
      truncated: state.truncated,
      totalFiles: state.totalFiles,
      builtAt: state.finishedAt,
    }
  }

  /**
   * Answer a "Go to File" query. Files do not need a language index: the walk
   * already lists every file, so the answer is a scored page over that listing.
   *
   * @param {string} root
   * @param {string} query
   * @param {{ limit?: number, offset?: number }} [options]
   */
  async function searchFiles(root, query, options = {}) {
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit ?? 50)) || 50, 500))
    const offset = Math.max(0, Math.trunc(Number(options.offset ?? 0)) || 0)
    const listed = await scanFiles(root)
    const needle = query.trim()
    const matches = needle === ''
      ? listed.files.map((file) => ({ file, score: 0 }))
      : listed.files
          .map((file) => ({ file, score: scoreFileMatch(file, needle) }))
          .filter((row) => row.score !== null)
          .sort((left, right) => (right.score ?? 0) - (left.score ?? 0) || left.file.localeCompare(right.file))
    return {
      state: 'ready',
      root,
      query: needle,
      total: matches.length,
      offset,
      limit,
      truncated: listed.truncated,
      results: matches.slice(offset, offset + limit),
      ms: listed.ms,
    }
  }

  /**
   * Reverse edges for the inheritance graph of one root, rebuilt only when the
   * entry list identity changes. Building it is one pass over the entries;
   * keeping it makes "who implements this?" a map lookup instead of a scan on
   * every click, and a rebuild invalidates it by itself.
   * @type {Map<string, { entries: TypeEntry[], byFqcn: Map<string, TypeEntry>, bySimple: Map<string, TypeEntry[]>, children: Map<string, TypeEntry[]> }>}
   */
  const graphs = new Map()

  /** @param {string} root */
  function graphFor(root) {
    const state = slot(root)
    const cached = graphs.get(root)
    if (cached !== undefined && cached.entries === state.entries) return cached
    /** @type {Map<string, TypeEntry>} */
    const byFqcn = new Map()
    /** @type {Map<string, TypeEntry[]>} */
    const bySimple = new Map()
    for (const entry of state.entries) {
      byFqcn.set(entry.fqcn.toLowerCase(), entry)
      const key = entry.name.toLowerCase()
      const bucket = bySimple.get(key)
      if (bucket === undefined) bySimple.set(key, [entry])
      else bucket.push(entry)
    }
    /** @type {Map<string, TypeEntry[]>} */
    const children = new Map()
    const graph = { entries: state.entries, byFqcn, bySimple, children }
    for (const entry of state.entries) {
      const names = Array.isArray(entry.supertypes) ? entry.supertypes : []
      for (const name of names) {
        const parent = resolveSupertypeName(name, entry, byFqcn, bySimple)
        if (parent === null) continue
        const key = parent.fqcn.toLowerCase()
        if (key === entry.fqcn.toLowerCase()) continue
        const bucket = children.get(key)
        if (bucket === undefined) children.set(key, [entry])
        else bucket.push(entry)
      }
    }
    graphs.set(root, graph)
    return graph
  }

  /** The link shape both lists of the hierarchy report. */
  function summaryOf(entry) {
    return { name: entry.name, kind: entry.kind, fqcn: entry.fqcn, file: entry.file, line: entry.line }
  }

  /** @param {ReturnType<typeof graphFor>} graph @param {string} wanted */
  function resolveEntry(graph, wanted) {
    const lower = String(wanted).toLowerCase()
    const exact = graph.byFqcn.get(lower)
    if (exact !== undefined) return exact
    const candidates = graph.bySimple.get(lower) ?? []
    if (candidates.length === 1) return candidates[0]
    // A simple name that exists more than once is ambiguous, so only a unique
    // top-level type may answer it.
    const topLevel = candidates.filter((entry) => entry.nesting.length === 0)
    return topLevel.length === 1 ? topLevel[0] : null
  }

  /**
   * The type hierarchy around one declaration: its direct `extends` /
   * `implements` targets and every transitive subtype found in the index.
   *
   * Resolution is name-based because Java imports are not modelled: an exact
   * fully-qualified match wins, then the owner's own package, then a unique
   * simple name. A name that cannot be resolved is reported instead of being
   * guessed, so the panel can say "not in this workspace" rather than inventing
   * an edge.
   * @param {string} root
   * @param {{ fqcn?: string, name?: string }} [target]
   */
  async function hierarchy(root, target = {}) {
    const started = Date.now()
    const wanted = typeof target.fqcn === 'string' && target.fqcn.trim() !== ''
      ? target.fqcn.trim()
      : typeof target.name === 'string' ? target.name.trim() : ''
    const state = slot(root)
    if (state.state === 'idle') await loadCache(root)
    ensureWatch(root)
    if (state.state !== 'ready' || state.entries.length === 0) {
      return {
        state: state.state === 'building' ? 'building' : 'idle',
        root,
        query: wanted,
        progress: state.progress,
        files: state.files.size,
        declaration: null,
        supertypes: [],
        subtypes: [],
        unresolvedSupertypes: [],
        truncated: false,
        ms: Date.now() - started,
      }
    }
    if (wanted === '') {
      return {
        state: 'ready',
        root,
        query: '',
        declaration: null,
        supertypes: [],
        subtypes: [],
        unresolvedSupertypes: [],
        truncated: false,
        ms: Date.now() - started,
      }
    }
    const graph = graphFor(root)
    const entry = resolveEntry(graph, wanted)
    if (entry === null) {
      return {
        state: 'ready',
        root,
        query: wanted,
        declaration: null,
        supertypes: [],
        subtypes: [],
        unresolvedSupertypes: [],
        truncated: false,
        ms: Date.now() - started,
      }
    }
    /** @type {string[]} */
    const unresolvedSupertypes = []
    /** @type {Array<ReturnType<typeof summaryOf>>} */
    const supertypes = []
    for (const name of Array.isArray(entry.supertypes) ? entry.supertypes : []) {
      const parent = resolveSupertypeName(name, entry, graph.byFqcn, graph.bySimple)
      if (parent === null) unresolvedSupertypes.push(name)
      else supertypes.push(summaryOf(parent))
    }
    /** @type {Array<ReturnType<typeof summaryOf> & { depth: number }>} */
    const subtypes = []
    const seen = new Set([entry.fqcn.toLowerCase()])
    let frontier = [entry.fqcn.toLowerCase()]
    for (let depth = 1; depth <= HIERARCHY_MAX_DEPTH; depth += 1) {
      if (frontier.length === 0 || subtypes.length >= HIERARCHY_MAX_SUBTYPES) break
      const next = []
      for (const key of frontier) {
        for (const child of graph.children.get(key) ?? []) {
          const childKey = child.fqcn.toLowerCase()
          if (seen.has(childKey)) continue
          seen.add(childKey)
          next.push(childKey)
          subtypes.push({ ...summaryOf(child), depth })
          if (subtypes.length >= HIERARCHY_MAX_SUBTYPES) break
        }
        if (subtypes.length >= HIERARCHY_MAX_SUBTYPES) break
      }
      frontier = next
    }
    return {
      state: 'ready',
      root,
      query: wanted,
      declaration: summaryOf(entry),
      supertypes,
      subtypes,
      unresolvedSupertypes,
      truncated: subtypes.length >= HIERARCHY_MAX_SUBTYPES,
      total: state.entries.length,
      ms: Date.now() - started,
    }
  }

  /** @param {string} root */
  function forget(root) {
    const control = watches.get(root)
    if (control !== undefined) {
      try { control.watcher?.close?.() } catch { /* already closed */ }
      if (control.timer !== null) clearTimeout(control.timer)
      if (control.poll !== null) clearInterval(control.poll)
      if (control.saves !== null) clearTimeout(control.saves)
      watches.delete(root)
    }
    scans.delete(root)
    fileScans.delete(root)
    indexes.delete(root)
    graphs.delete(root)
  }

  /**
   * Drop every root and stop every watcher. The host calls this when the plugin
   * is disabled, so a reload cannot leave recursive watchers and pollers behind.
   */
  function dispose() {
    for (const root of [...indexes.keys()]) forget(root)
    for (const root of [...watches.keys()]) forget(root)
    scans.clear()
    fileScans.clear()
    graphs.clear()
  }

  return { search, searchFiles, hierarchy, status, start, warm, touch, forget, dispose, cachePath, cacheDirectory: directory }
}

export { cacheDir }
