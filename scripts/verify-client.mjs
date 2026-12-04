/**
 * Self-check for the browser half.
 *
 * Loads `client.js` against a fake `window.__ModuleLoader__`, a small React
 * stand-in that runs hooks, effects, state updates and async replies, and a
 * recording service context. Registration mistakes, wrong service names and
 * — the failure mode that matters most here — a component that throws only
 * once real data arrives, fail here instead of showing a blank panel.
 *
 * Run with the desktop Node (Electron in Node mode):
 *   ELECTRON_RUN_AS_NODE=1 "<DeepSeek Harness.exe>" scripts/verify-client.mjs
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const source = readFileSync(join(here, '..', 'client.js'), 'utf8')

let loaded = null
/** The component instance whose hooks the stand-in is currently serving. */
let current = null

const React = {
  createElement(type, props, ...children) {
    return { type, props: { ...(props ?? {}), children: children.length === 0 ? undefined : children } }
  },
  Fragment: 'Fragment',
  useState(initial) {
    const instance = current
    const index = instance.cursor
    instance.cursor += 1
    if (instance.hooks[index] === undefined) {
      instance.hooks[index] = { value: typeof initial === 'function' ? initial() : initial }
    }
    const slot = instance.hooks[index]
    return [slot.value, (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next
      if (!Object.is(value, slot.value)) {
        slot.value = value
        instance.dirty = true
      }
    }]
  },
  useEffect(effect, deps) {
    const instance = current
    const index = instance.cursor
    instance.cursor += 1
    if (instance.fx[index] === undefined) instance.fx[index] = { ran: false, deps: undefined }
    const slot = instance.fx[index]
    const changed = !slot.ran || !Array.isArray(deps)
      || deps.length !== (slot.deps === undefined ? -1 : slot.deps.length)
      || deps.some((value, position) => !Object.is(value, slot.deps[position]))
    if (!changed) return undefined
    slot.ran = true
    slot.deps = deps
    if (typeof instance.cleanups[index] === 'function') instance.cleanups[index]()
    const cleanup = effect()
    instance.cleanups[index] = typeof cleanup === 'function' ? cleanup : undefined
    return instance.cleanups[index]
  },
  useMemo(factory) {
    current.cursor += 1
    return factory()
  },
  useCallback(fn) {
    current.cursor += 1
    return fn
  },
  useRef(initial) {
    const instance = current
    const index = instance.cursor
    instance.cursor += 1
    if (instance.hooks[index] === undefined) instance.hooks[index] = { current: initial ?? null }
    return instance.hooks[index]
  },
}

/** A tab record the assertion helpers can walk. */
const tree = () => null

/** Page-level keydown listeners, recorded so the double-Shift gesture is testable. */
const windowListeners = new Map()

globalThis.window = {
  addEventListener(type, handler) {
    const list = windowListeners.get(type) ?? []
    list.push(handler)
    windowListeners.set(type, list)
  },
  removeEventListener(type, handler) {
    const list = windowListeners.get(type) ?? []
    windowListeners.set(type, list.filter((entry) => entry !== handler))
  },
  __ModuleLoader__: {
    load({ id, factory }) {
      loaded = { id, exports: factory((name) => (name === 'react' ? React : undefined)) }
    },
  },
}
/** Nodes the plugin appended to the fake `document.head` (the scroll skin). */
const headChildren = []
globalThis.document = {
  addEventListener() {},
  removeEventListener() {},
  // The scroll-skin effect deletes a sheet left behind by an earlier enable before
  // adding its own, so the stand-in must find one. Only this selector matters here.
  querySelector(selector) {
    if (selector !== 'style[data-dsh-idea-plugin="scroll"]') return null
    return headChildren.find((node) => node.attributes && node.attributes['data-dsh-idea-plugin'] === 'scroll') ?? null
  },
  querySelectorAll() { return [] },
  createElement() {
    return {
      style: {},
      select() {},
      remove() { if (this.parentNode) this.parentNode.removeChild(this) },
      appendChild() {},
      focus() {},
      attributes: {},
      textContent: '',
      setAttribute(name, value) { this.attributes[name] = value; this[name] = value },
    }
  },
  head: {
    appendChild(node) { headChildren.push(node); node.parentNode = this; return node },
    removeChild(node) {
      const at = headChildren.indexOf(node)
      if (at >= 0) headChildren.splice(at, 1)
      node.parentNode = null
      return node
    },
  },
  body: { appendChild() {}, removeChild() {} },
  execCommand() { return true },
}
try {
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async () => {} },
  })
} catch { /* Node exposes navigator as a getter; copy degrades to the textarea path */ }

// Replies for the panel's own endpoints, so state updates land on real payloads.
/** Replaced by the environment test to put an issue in front of the panel. */
let envReply = {
  ok: true,
  checks: [{ id: 'node', status: 'ok', required: true, data: { version: 'v22.0.0', platform: 'win32/x64' } }],
  node: 'v22.0.0',
  platform: 'win32/x64',
}

const replies = {
  '/health': { ok: true },
  '/index/status': { state: 'ready', root: 'D:/repo', files: 2, indexed: 2, total: 2, failed: 0, progress: 100, truncated: false, ms: 3 },
  '/index/start': { state: 'ready', root: 'D:/repo', files: 2, indexed: 2, total: 2, failed: 0, progress: 100, truncated: false, ms: 3 },
  '/index/search': {
    state: 'ready',
    root: 'D:/repo',
    query: 'Hello',
    total: 2,
    failed: 0,
    truncated: false,
    rebuilding: false,
    results: [
      { name: 'Hello', kind: 'class', fqcn: 'com.demo.Hello', nesting: [], package: 'com.demo', file: 'src/Hello.java', line: 7, modifiers: ['public'], score: 1000 },
      { name: 'HelloService', kind: 'interface', fqcn: 'com.demo.HelloService', nesting: [], package: 'com.demo', file: 'src/HelloService.java', line: 3, modifiers: ['public'], score: 900 },
    ],
  },
  '/index/file': {
    file: 'src/Hello.java',
    line: 7,
    total: 3,
    truncated: false,
    bytes: 40,
    lines: [
      { number: 6, text: 'public class Hello {' },
      { number: 7, text: '  void hi() {}' },
      { number: 8, text: '  // Hello again' },
      { number: 9, text: '}' },
    ],
  },
  '/index/preview': {
    file: 'src/Hello.java',
    line: 7,
    startLine: 5,
    endLine: 9,
    total: 9,
    lines: [
      { number: 5, text: '' },
      { number: 6, text: 'public class Hello {' },
      { number: 7, text: '  void hi() {}' },
      { number: 8, text: '  // Hello again' },
      { number: 9, text: '}' },
    ],
  },
  '/index/hierarchy': {
    state: 'ready',
    root: 'D:/repo',
    query: 'demo.Hello',
    ms: 2,
    truncated: false,
    declaration: { name: 'Hello', kind: 'class', fqcn: 'demo.Hello', file: 'src/Hello.java', line: 7 },
    supertypes: [
      { name: 'Base', kind: 'class', fqcn: 'demo.Base', file: 'src/Base.java', line: 3 },
    ],
    subtypes: [
      { name: 'HelloKid', kind: 'class', fqcn: 'demo.HelloKid', file: 'src/HelloKid.java', line: 5, depth: 1 },
    ],
    unresolvedSupertypes: ['some.other.Missing'],
  },
  '/index/files': {
    state: 'ready',
    root: 'D:/repo',
    query: 'Hello',
    total: 3,
    offset: 0,
    limit: 100,
    truncated: false,
    ms: 4,
    results: [
      { file: 'src/Hello.java', size: 40, mtimeMs: 1, score: 1000 },
      { file: 'docs/HelloGuide.md', size: 12, mtimeMs: 1, score: 980 },
      { file: 'src/service/hello/HelloPort.java', size: 9, mtimeMs: 1, score: 700 },
    ],
  },
  '/git/status': {
    isRepo: true,
    root: 'D:/repo',
    repo: 'D:/repo',
    branch: 'main',
    upstream: 'origin/main',
    ahead: 2,
    behind: 1,
    changes: [
      { path: 'src/Hello.java', change: 'M', staged: false, untracked: false },
      { path: 'src/New.java', change: '?', staged: false, untracked: true },
      { path: 'docs/README.md', change: 'M', staged: true, untracked: false },
    ],
  },
  '/git/diff': { file: 'src/Hello.java', truncated: false, diff: '@@ -1 +1 @@\n-public class Hello {}\n+public class Hello {\n+}\n' },
  '/git/log': { entries: [] },
  '/git/modules': {
    isRepo: true,
    repo: 'D:/repo',
    modules: [
      { dir: '', name: 'repo' },
      { dir: 'mod-a', name: 'mod-a' },
    ],
  },
}
globalThis.fetch = async (url, init) => {
  const path = String(url).slice(String(url).indexOf('/dsh-idea-plugin/api') + '/dsh-idea-plugin/api'.length)
  let body = null
  try { body = init && init.body ? JSON.parse(init.body) : null } catch { body = null }
  record.requests.push({ path, body })
  // A reply may be a function, so a check can make one endpoint slow and watch
  // what the panel does while a request is still in flight.
  const raw = (path === '/env/check' ? envReply : replies[path]) ?? { ok: true }
  const payload = typeof raw === 'function' ? await raw({ path, body }) : raw
  if (path === '/index/preview') record.previewReplies.push(payload)
  return { ok: true, status: 200, json: async () => payload }
}

// `DSH_IDEA_PAYLOAD` swaps the Git replies for a snapshot dumped from a real
// repository, so the panel can be rendered against production-shaped data.
if (process.env.DSH_IDEA_PAYLOAD) {
  const snapshot = JSON.parse(readFileSync(process.env.DSH_IDEA_PAYLOAD, 'utf8'))
  if (snapshot.status) replies['/git/status'] = snapshot.status
  if (snapshot.modules) replies['/git/modules'] = snapshot.modules
}

// Evaluate the browser bundle exactly as the page's loader would.
new Function(source)()

const failures = []
function check(name, condition, detail) {
  if (condition) console.log(`  ok   ${name}`)
  else {
    failures.push(name)
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${String(detail)}`}`)
  }
}

/** Every mounted instance, so a test can unmount what earlier tests left open. */
const mounted = []

/**
 * Run every pending effect cleanup, newest first (what closing a tab does), and
 * forget where the last panel had been. The panel deliberately remembers its
 * view and query across a remount, so a test that wants a *fresh page* has to
 * say so — otherwise one check's state leaks into the next.
 */
function disposeAll() {
  while (mounted.length > 0) mounted.pop().dispose()
  if (typeof bundle.resetPanelState === 'function') bundle.resetPanelState()
}

/** Mount a component, let its effects settle, then re-render while state changes. */
async function mount(Component, props, passes = 10, options = {}) {
  // Every mount starts from a blank page unless the check is explicitly about
  // surviving a remount: the panel remembers its view and query on purpose.
  if (options.keepState !== true && typeof bundle.resetPanelState === 'function') bundle.resetPanelState()
  const instance = { hooks: [], fx: [], cleanups: [], cursor: 0, dirty: false }
  instance.dispose = () => {
    for (let index = instance.cleanups.length - 1; index >= 0; index -= 1) {
      if (typeof instance.cleanups[index] === 'function') instance.cleanups[index]()
      instance.cleanups[index] = undefined
    }
  }
  mounted.push(instance)
  const settle = async () => {
    let rendered
    for (let pass = 0; pass < passes; pass += 1) {
      current = instance
      instance.cursor = 0
      instance.dirty = false
      rendered = Component(props)
      // Two macrotasks: enough for a fetch reply plus the state update it causes.
      await new Promise((resolve) => setTimeout(resolve, 0))
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!instance.dirty) break
    }
    return rendered
  }
  try {
    const node = await settle()
    return { node, settle, error: '', dispose: instance.dispose }
  } catch (cause) {
    return { node: null, settle, error: String(cause && cause.message ? cause.message : cause), dispose: instance.dispose }
  }
}

/** Every rendered node, flattened (arrays included: children may be a list). */
function nodes(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) nodes(child, out)
    return out
  }
  if (node === null || node === undefined || typeof node !== 'object') return out
  out.push(node)
  const children = node.props && node.props.children
  const list = Array.isArray(children) ? children : children === undefined ? [] : [children]
  for (const child of list) nodes(child, out)
  return out
}

/** The first button whose label is `label`. */
function button(node, label) {
  return nodes(node).find((candidate) => candidate.type === 'button' && text(candidate).includes(label))
}

/** Text content of a rendered subtree. */
function text(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map((child) => text(child)).join('')
  if (typeof node !== 'object') return ''
  const children = node.props && node.props.children
  const list = Array.isArray(children) ? children : children === undefined ? [] : [children]
  return list.map((child) => text(child)).join(' ')
}

/** Fire one synthetic keydown at every page-level listener (the double Shift). */
function dispatchKey(init) {
  const event = {
    key: '',
    repeat: false,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    target: null,
    ...init,
  }
  for (const listener of windowListeners.get('keydown') ?? []) listener(event)
}

check('the bundle registers under the package name', loaded !== null && loaded.id === 'dsh-idea-plugin', loaded && loaded.id)
const bundle = loaded ? loaded.exports : {}
check('the bundle exposes inject and apply', Array.isArray(bundle.inject) && typeof bundle.apply === 'function')
check(
  'inject names the services the panel uses',
  JSON.stringify(bundle.inject) === JSON.stringify(['slots', 'sidebarRightTabs', 'sidebarRight', 'shortcuts', 'locale']),
  JSON.stringify(bundle.inject),
)

// A recording context: every registration is captured, effects run immediately.
const record = { locale: null, tabs: [], bodies: [], titles: [], shortcuts: null, shortcutList: [], effects: [], disposers: {}, opened: [], requests: [], previewReplies: [] }
const locale = {
  register(ns, dictionaries) { record.locale = { ns, dictionaries }; return () => {} },
  bind() { return (key) => `t:${key}` },
}
const ctx = {
  locale,
  logger: { warn() {}, info() {} },
  effect(register, label) {
    record.effects.push(label)
    const dispose = register()
    // Keep the function disposers so a check can prove something really leaves the
    // document (the scroll skin) rather than only being registered.
    if (typeof dispose === 'function') record.disposers[label] = dispose
    return dispose
  },
  sidebarRightTabs: {
    register(definition) { record.tabs.push(definition); return () => {} },
  },
  sidebarRight: {
    openTab(kind, options) { record.opened.push({ kind, ...(options ?? {}) }) },
  },
  shortcuts: {
    register(command) {
      // Keep every command (Ctrl+Shift+N and Ctrl+E) and mirror the first one
      // into `record.shortcuts` so the older assertions keep their subject.
      record.shortcutList.push(command)
      record.shortcuts = record.shortcutList[0]
      return () => {}
    },
  },
  slots: {
    inject(name, register) { return register() },
    register(options, Component) {
      const entry = { options, Component }
      if (options.name === 'sidebar.right.pane.tab.title') record.titles.push(entry)
      else record.bodies.push(entry)
      return () => {}
    },
  },
}

bundle.apply(ctx)

const searchTab = record.tabs.find((definition) => definition.kind === 'idea-search')
const fileTab = record.tabs.find((definition) => definition.kind === 'idea-file')
const panelBody = record.bodies.find((entry) => entry.options.key === 'dsh-idea-plugin')
const fileBody = record.bodies.find((entry) => entry.options.key === 'dsh-idea-plugin-file')
const fileTitle = record.titles.find((entry) => entry.options.key === 'dsh-idea-plugin-file')

check('apply registers the dictionaries', record.locale !== null && record.locale.ns === 'dsh-idea-plugin')
check('apply registers the tab type', searchTab !== undefined && searchTab.kind === 'idea-search', searchTab && searchTab.kind)
check('the tab type is keyed by the package name', searchTab !== undefined && searchTab.id === 'dsh-idea-plugin')
check('the guide entry carries the translated title', searchTab !== undefined && searchTab.guide[0].title() === 't:tab')
check('the panel body lands on the right slot', panelBody !== undefined)
check('the body key matches the tab type id', panelBody !== undefined && panelBody.options.key === 'dsh-idea-plugin')
check('a file tab type exists and is one-per-open', fileTab !== undefined && fileTab.multiple === true && fileTab.kind === 'idea-file', JSON.stringify(fileTab))
check('the file body is registered', fileBody !== undefined && fileBody.options.name === 'sidebar.right.pane.tab')
check('the file title seat is registered', fileTitle !== undefined && fileTitle.options.name === 'sidebar.right.pane.tab.title', JSON.stringify(fileTitle && fileTitle.options))
const hierarchyTab = record.tabs.find((definition) => definition.kind === 'idea-hierarchy')
const hierarchyBody = record.bodies.find((entry) => entry.options.key === 'dsh-idea-plugin-hierarchy')
const hierarchyTitle = record.titles.find((entry) => entry.options.key === 'dsh-idea-plugin-hierarchy')
check('a hierarchy tab type exists and is one-per-type', hierarchyTab !== undefined && hierarchyTab.multiple === true && hierarchyTab.kind === 'idea-hierarchy', JSON.stringify(hierarchyTab))
check(
  'the hierarchy body and title seat are registered',
  hierarchyBody !== undefined && hierarchyBody.options.name === 'sidebar.right.pane.tab'
    && hierarchyTitle !== undefined && hierarchyTitle.options.name === 'sidebar.right.pane.tab.title',
  JSON.stringify({ bodies: hierarchyBody && hierarchyBody.options, titles: hierarchyTitle && hierarchyTitle.options }),
)
check('Ctrl+Shift+N is registered as a command', record.shortcuts !== null && record.shortcuts.id === 'dsh-idea-plugin.search', record.shortcuts && record.shortcuts.id)
check(
  'Ctrl+Shift+N opens the panel and focuses search',
  record.shortcuts !== null && (() => {
    const resolved = record.shortcuts.resolve({ target: null, source: 'document', modal: null })
    if (resolved.status !== 'handled') return false
    resolved.run()
    return record.opened.length === 1 && record.opened[0].kind === 'idea-search'
  })(),
  JSON.stringify(record.opened),
)
check('every registration is disposable', record.effects.length === 14, JSON.stringify(record.effects))

// The scrollbar skin: it must reach the document (inline styles cannot express
// `::-webkit-scrollbar`), cover both axes, stay scoped to our own class, and leave
// again on dispose — enabling and disabling the plugin repeatedly must not stack
// copies of the sheet.
const skin = headChildren.filter((node) => node['data-dsh-idea-plugin'] === 'scroll')
check(
  'the scrollbar skin is injected once into the document head',
  skin.length === 1 && /::-webkit-scrollbar-thumb/.test(String(skin[0] && skin[0].textContent)),
  `skin nodes=${skin.length} head=${JSON.stringify(headChildren.length)}`,
)
check(
  'the skin widens both bars and stays scoped to the plugin',
  skin.length === 1
    && /\.dsh-idea-scroll\.dsh-idea-scroll::-webkit-scrollbar\{width:12px;height:12px\}/.test(String(skin[0].textContent))
    && /\.dsh-idea-scroll\{scrollbar-gutter:stable/.test(String(skin[0].textContent))
    && !/(^|\})\s*::-webkit-scrollbar/.test(String(skin[0].textContent)),
  skin.length === 1 ? String(skin[0].textContent).slice(0, 120) : 'no sheet',
)
// A dropped brace silently disables every rule after it, and no browser reports it.
check(
  'the skin is balanced CSS',
  skin.length === 1
    && String(skin[0].textContent).split('{').length === String(skin[0].textContent).split('}').length,
  skin.length === 1 ? `${String(skin[0].textContent).split('{').length - 1} blocks` : 'no sheet',
)
// The row tint lives in the same sheet, which is why it is asserted here and not
// next to the reader: React cannot express a `:hover` rule either.
check(
  'the skin tints the code row under the pointer',
  skin.length === 1 && /\.dsh-idea-code-row:hover\{background:/.test(String(skin[0].textContent)),
  'no hover rule',
)
const disposeSkin = record.disposers['dsh-idea-plugin: scroll skin']
check('the scroll skin is disposed with the plugin', typeof disposeSkin === 'function', typeof disposeSkin)
if (typeof disposeSkin === 'function') {
  disposeSkin()
  check('disposing the skin takes the element out of the head', headChildren.length === 0, String(headChildren.length))
}

const recentCommand = record.shortcutList.find((command) => command.id === 'dsh-idea-plugin.recent')
check('Ctrl+E is registered as its own command', recentCommand !== undefined && recentCommand.id === 'dsh-idea-plugin.recent', JSON.stringify(record.shortcutList.map((command) => command.id)))
check(
  'Ctrl+E opens the panel and asks for the recent view',
  recentCommand !== undefined && recentCommand.defaults['desktop:windows']?.code === 'KeyE'
    && recentCommand.regions.includes('page') && (() => {
      const resolved = recentCommand.resolve({ target: null, source: 'document', modal: null })
      if (resolved.status !== 'handled') return false
      resolved.run()
      return record.opened.some((entry) => entry.kind === 'idea-search')
    })(),
  JSON.stringify({ opened: record.opened, defaults: recentCommand && recentCommand.defaults }),
)

const textCommand = record.shortcutList.find((command) => command.id === 'dsh-idea-plugin.text')
check('Ctrl+Shift+F is registered as its own command', textCommand !== undefined, JSON.stringify(record.shortcutList.map((command) => command.id)))
check(
  'Ctrl+Shift+F opens the panel and asks for the text view',
  textCommand !== undefined && textCommand.defaults['desktop:windows']?.code === 'KeyF'
    && textCommand.defaults['desktop:windows']?.modifiers?.includes('shift')
    && textCommand.regions.includes('page') && (() => {
      const resolved = textCommand.resolve({ target: null, source: 'document', modal: null })
      if (resolved.status !== 'handled') return false
      resolved.run()
      return record.opened.some((entry) => entry.kind === 'idea-search')
    })(),
  JSON.stringify({ opened: record.opened, defaults: textCommand && textCommand.defaults }),
)

// ---------------------------------------------------------------------------
// Renders: once with no data (first frame) and once after the replies land.
// ---------------------------------------------------------------------------

const panelProps = { t: (key) => `t:${key}`, sessionId: 's1' }
const panelFirst = await mount(panelBody.Component, panelProps)
check('the panel renders without throwing', panelFirst.error === '', panelFirst.error)

// The Git view is where the shared pill helper is used; render it with data.
let gitError = ''
let gitText = ''
try {
  const panel = await mount(panelBody.Component, panelProps)
  const gitButton = button(panel.node, 't:gitTab')
  if (gitButton === undefined) gitError = 'no Git segment found'
  else {
    gitButton.props.onClick()
    const afterSwitch = await panel.settle()
    const row = nodes(afterSwitch).find((candidate) => candidate.props && typeof candidate.props.onClick === 'function'
      && String(candidate.props.title ?? '').includes('src/Hello.java'))
    if (row !== undefined) {
      row.props.onClick()
      gitText = text(await panel.settle())
    } else {
      gitError = 'no change row found'
    }
    gitText = gitText === '' ? text(afterSwitch) : gitText
  }
} catch (cause) {
  gitError = String(cause && cause.message ? cause.message : cause)
}
check('the Git view renders with a repository payload', gitError === '' && gitText.includes('main'), gitError || gitText.slice(0, 80))

// File-type tiles: a Java row shows the Java mark, a Markdown row its own.
let tileError = ''
let tileMarks = []
try {
  const panel = await mount(panelBody.Component, panelProps)
  const gitButton = button(panel.node, 't:gitTab')
  if (gitButton === undefined) tileError = 'no Git segment found'
  else {
    gitButton.props.onClick()
    tileMarks = nodes(await panel.settle())
      .filter((candidate) => candidate.type === 'span' && typeof candidate.props.title === 'string')
      .map((candidate) => `${String(candidate.props.title)}=${text(candidate)}`)
  }
} catch (cause) {
  tileError = String(cause && cause.message ? cause.message : cause)
}
check(
  'change rows carry file-type tiles',
  tileError === '' && tileMarks.includes('Java=J') && tileMarks.includes('Markdown=M'),
  tileError || tileMarks.slice(0, 10).join(','),
)

// IDEA style grouping: group-by menu, compacted directory rows, expand/collapse
// all, and the module view.
let treeError = ''
let treeText = ''
const fakeEvent = () => ({ clientX: 12, clientY: 12, preventDefault() {} })
try {
  const panel = await mount(panelBody.Component, panelProps)
  const gitButton = button(panel.node, 't:gitTab')
  const chooseGroup = async (view, label) => {
    const control = button(view, 't:groupBy')
    if (control === undefined) throw new Error('no group-by control')
    control.props.onClick(fakeEvent())
    view = await panel.settle()
    const option = button(view, label)
    if (option === undefined) throw new Error(`no ${label} option`)
    option.props.onClick()
    return await panel.settle()
  }
  if (gitButton === undefined) treeError = 'no Git segment found'
  else {
    gitButton.props.onClick()
    let view = await panel.settle()
    view = await chooseGroup(view, 't:viewDir')
    if (!text(view).includes('Hello.java')) treeError = 'directory view lost the files'
    const folder = nodes(view).find((candidate) => candidate.type === 'button'
      && candidate.props && candidate.props.title === 'src')
    if (folder === undefined) treeError = treeError || 'no src directory row'
    const collapse = button(view, 't:collapseAll')
    if (collapse === undefined) treeError = treeError || 'no collapse-all control'
    else {
      collapse.props.onClick()
      view = await panel.settle()
      if (text(view).includes('Hello.java')) treeError = 'collapse all left the files open'
      const expand = button(view, 't:expandAll')
      if (expand === undefined) treeError = treeError || 'no expand-all control'
      else {
        expand.props.onClick()
        view = await panel.settle()
        if (!text(view).includes('Hello.java')) treeError = 'expand all did not bring the files back'
      }
    }
    view = await chooseGroup(view, 't:viewModule')
    treeText = text(view)
  }
} catch (cause) {
  treeError = String(cause && cause.message ? cause.message : cause)
}
check(
  'the change list groups by directory or module with expand and collapse all',
  treeError === '' && treeText.includes('Hello.java') && treeText.includes('t:repoRoot'),
  treeError || treeText.slice(0, 120),
)

// The search view: typing reaches the host after the debounce, and the reply
// renders as rows — the entry point every file tab is opened from.
let searchError = ''
let searchText = ''
try {
  const panel = await mount(panelBody.Component, panelProps)
  const input = nodes(panel.node).find((candidate) => candidate.type === 'input')
  if (input === undefined) searchError = 'no search input'
  else {
    input.props.onChange({ target: { value: 'Hello' } })
    await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    searchText = text(await panel.settle())
  }
} catch (cause) {
  searchError = String(cause && cause.message ? cause.message : cause)
}
check('the search view renders result rows', searchError === '' && searchText.includes('HelloService'), searchError || searchText.slice(0, 120))

const fileProps = {
  t: (key) => `t:${key}`,
  useTabInfo: () => ({ tab: { navigation: { params: { root: 'D:/repo', file: 'src/Hello.java', line: 7 }, revision: 1 } } }),
}
const fileView = await mount(fileBody.Component, fileProps)
check('the file tab renders without throwing', fileView.error === '', fileView.error)
check(
  'the file tab renders the code once the reply lands',
  fileView.error === '' && text(fileView.node).includes('public class Hello'),
  text(fileView.node).slice(0, 120),
)

// Readability of the code reader: primary label colour (the theme's own "black"),
// a solid weight, the code font, and the class that gives the region its visible
// scrollbars. The sheet itself is checked above; this is the half React owns.
const codeScroll = nodes(fileView.node).find((candidate) => candidate.props && candidate.props['data-idea-code'] === '1')
const codeRow = nodes(fileView.node).find((candidate) => candidate.props && candidate.props.className === 'dsh-idea-code-row')
const codeSpan = codeRow === undefined
  ? undefined
  : nodes(codeRow).find((candidate) => String(candidate.props && candidate.props.style && candidate.props.style.color) === 'var(--dsw-alias-label-primary, inherit)')
check(
  'the code reader uses the primary text colour and a solid weight',
  codeSpan !== undefined
    && codeSpan.props.style.fontWeight === undefined
    && String(codeScroll && codeScroll.props.style.fontWeight) === '600'
    && /JetBrains Mono/.test(String(codeScroll && codeScroll.props.style.fontFamily)),
  JSON.stringify({ weight: codeScroll && codeScroll.props.style.fontWeight, colour: codeSpan && codeSpan.props.style.color }),
)
check(
  'the code region carries the scroll class and scrolls both ways',
  codeScroll !== undefined
    && codeScroll.props.className === 'dsh-idea-scroll'
    && codeScroll.props.style.overflowX === 'auto'
    && codeScroll.props.style.overflowY === 'auto',
  JSON.stringify(codeScroll && { className: codeScroll.props.className, style: codeScroll.props.style }),
)
// The metrics the changelog promises: a fixed gutter with a hairline, and the
// 12.5px/22px rhythm that `CODE_LINE_HEIGHT` also relies on to scroll to a line.
const codeGutter = codeRow === undefined
  ? undefined
  : nodes(codeRow).find((candidate) => /^\d+$/.test(text(candidate).trim()))
check(
  'the reader uses the documented 12.5px/22px metrics',
  String(codeScroll && codeScroll.props.style.fontSize) === '12.5px'
    && String(codeScroll && codeScroll.props.style.lineHeight) === '22px',
  `${String(codeScroll && codeScroll.props.style.fontSize)}/${String(codeScroll && codeScroll.props.style.lineHeight)}`,
)
check(
  'the gutter is a fixed lane with a hairline',
  codeGutter !== undefined
    && String(codeGutter.props.style.width) === '46px'
    && /1px solid/.test(String(codeGutter.props.style.borderRight)),
  JSON.stringify(codeGutter && { width: codeGutter.props.style.width, borderRight: codeGutter.props.style.borderRight }),
)

const emptyFile = await mount(fileBody.Component, {
  t: (key) => `t:${key}`,
  useTabInfo: () => ({ tab: { navigation: { params: {}, revision: 0 } } }),
})
check(
  'the file tab explains missing navigation instead of blanking',
  emptyFile.error === '' && text(emptyFile.node).includes('t:fileMissingTitle'),
  emptyFile.error || text(emptyFile.node).slice(0, 80),
)

const titleView = await mount(fileTitle.Component, {
  useTabInfo: () => ({ tab: { navigation: { params: { file: 'src/A.java', line: 7 }, revision: 1 } } }),
})
check('the file title renders `A.java:7`', titleView.error === '' && text(titleView.node).includes('A.java:7'), titleView.error || text(titleView.node))

// In-file find: the header button opens the bar, a query marks hits and lines.
let findError = ''
let findText = ''
let marks = 0
try {
  const view = await mount(fileBody.Component, fileProps)
  const toggle = nodes(view.node).find((candidate) => candidate.props && candidate.props.title === 't:findTitle')
  if (toggle === undefined) findError = 'no find button'
  else {
    toggle.props.onClick()
    const opened = await view.settle()
    const input = nodes(opened).find((candidate) => candidate.type === 'input' && candidate.props.placeholder === 't:findPlaceholder')
    if (input === undefined) findError = 'no find input'
    else {
      input.props.onChange({ target: { value: 'Hello' } })
      const found = await view.settle()
      marks = nodes(found).filter((candidate) => candidate.type === 'mark').length
      findText = text(found)
    }
  }
} catch (cause) {
  findError = String(cause && cause.message ? cause.message : cause)
}
check('Ctrl+F find bar marks every match', findError === '' && marks >= 2, findError || `marks=${String(marks)} text=${findText.slice(0, 80)}`)

// Clicking a search result opens the file tab with its parameters.
let openError = ''
let previewOk = false
let pageOk = false
let previewText = ''
try {
  record.opened.length = 0
  const panel = await mount(panelBody.Component, panelProps)
  const input = nodes(panel.node).find((candidate) => candidate.type === 'input')
  if (input === undefined) openError = 'no search input'
  else {
    input.props.onChange({ target: { value: 'Hello' } })
    await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    const withData = await panel.settle()
    const row = nodes(withData).find((candidate) => candidate.props && typeof candidate.props.onClick === 'function'
      && String(candidate.props.title ?? '').includes('Hello'))
    if (row === undefined) openError = 'no result row'
    else {
      // IDEA behaviour: one click previews on the right, Enter opens the tab.
      row.props.onClick()
      await panel.settle()
      await new Promise((resolve) => setTimeout(resolve, 160))
      const withPreview = await panel.settle()
      previewText = text(withPreview)
      previewOk = previewText.includes('public class Hello')
      const searchCall = record.requests.filter((call) => call.path === '/index/search').pop()
      pageOk = searchCall !== undefined && searchCall.body !== null
        && searchCall.body.limit === 100 && searchCall.body.offset === 0
      row.props.onDoubleClick()
      const opened = record.opened.find((call) => call.kind === 'idea-file')
      if (opened === undefined) openError = 'openTab was not called'
      else if (!opened.params || opened.params.file !== 'src/Hello.java') openError = `bad params ${JSON.stringify(opened.params)}`
    }
  }
} catch (cause) {
  openError = String(cause && cause.message ? cause.message : cause)
}
check('a search result opens the file tab with its file', openError === '', openError)
check('opening a file records it in the recent list',
  record.requests.some((call) => call.path === '/recent/touch' && call.body?.entry?.file === 'src/Hello.java'),
  JSON.stringify(record.requests.filter((call) => call.path === '/recent/touch').map((call) => call.body)))
check('one click previews the source on the right', previewOk,
  `preview calls=${String(record.previewReplies.length)} lines=${String(record.previewReplies.at(-1)?.lines?.length)} text=${previewText.slice(-160)}`)
check('the query carries a page and a page size', pageOk, 'search request was not paginated')

// "Go to File": the third view asks the walk, not the language index.
let filesError = ''
let filesText = ''
let filesCall = null
try {
  const panel = await mount(panelBody.Component, panelProps)
  const filesSegment = button(panel.node, 't:filesTab')
  if (filesSegment === undefined) filesError = 'no Files segment'
  else {
    filesSegment.props.onClick()
    const withInput = await panel.settle()
    const input = nodes(withInput).find((candidate) => candidate.type === 'input' && candidate.props.placeholder === 't:filePlaceholder')
    if (input === undefined) filesError = 'no file search input'
    else {
      input.props.onChange({ target: { value: 'Hello' } })
      await panel.settle()
      await new Promise((resolve) => setTimeout(resolve, 320))
      const withData = await panel.settle()
      filesText = text(withData)
      filesCall = record.requests.filter((call) => call.path === '/index/files').pop()
      if (filesCall === undefined) filesError = '/index/files was not requested'
      else if (filesCall.body === null || filesCall.body.limit !== 100 || filesCall.body.offset !== 0) {
        filesError = `bad paging ${JSON.stringify(filesCall.body)}`
      } else if (!/HelloGuide\.md/.test(filesText)) filesError = 'file rows not rendered'
    }
  }
} catch (cause) {
  filesError = String(cause && cause.message ? cause.message : cause)
}
check('the Files view searches by path with paging', filesError === '', filesError || filesText.slice(-160))

// Recent files (Ctrl+E): the segment asks the host for its list, and the rows
// render with the same shape as the other views.
let recentError = ''
let recentText = ''
let recentCall = null
try {
  replies['/recent/list'] = {
    root: 'D:/repo',
    entries: [
      { file: 'src/Recent.java', line: 3, name: 'Recent', fqcn: 'demo.Recent', kind: 'class' },
      { file: 'docs/Guide.md', line: 1, name: 'Guide', fqcn: '', kind: '' },
    ],
  }
  const panel = await mount(panelBody.Component, panelProps)
  const segment = button(panel.node, 't:recentTab')
  if (segment === undefined) recentError = 'no Recent segment'
  else {
    segment.props.onClick()
    const withData = await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 160))
    recentText = text(await panel.settle())
    recentCall = record.requests.filter((call) => call.path === '/recent/list').pop()
    if (recentCall === undefined) recentError = '/recent/list was not requested'
    else if (recentCall.body === null || recentCall.body.limit !== 60) recentError = `bad limit ${JSON.stringify(recentCall.body)}`
    else if (!recentText.includes('Recent.java') || !recentText.includes('src/:3')) recentError = 'recent rows not rendered'
  }
} catch (cause) {
  recentError = String(cause && cause.message ? cause.message : cause)
}
check('the Recent view asks the host for its list and renders it', recentError === '', `${recentError} | text=${recentText.slice(-300)} | body=${JSON.stringify(recentCall && recentCall.body)}`)

// Text search ("find in path"): the segment sends the query to /index/text, the
// two switches travel with it, and a row opens the file at the matched line.
let textError = ''
let textText = ''
let textCalls = []
try {
  replies['/index/text'] = {
    state: 'ready',
    root: 'D:/repo',
    query: '未获取到',
    regex: false,
    caseSensitive: false,
    matches: [
      { file: 'src/main/java/demo/Message.java', line: 3, column: 18, text: 'String hint = "未获取到平台应用对象";' },
      { file: 'src/main/java/demo/Message.java', line: 9, column: 5, text: 'String other = "未获取到用户";' },
    ],
    total: 2,
    files: 12,
    matchedFiles: 1,
    skippedBinary: 1,
    capped: false,
    partial: false,
    truncatedFiles: false,
    ms: 7,
  }
  replies['/index/preview'] = { file: 'src/main/java/demo/Message.java', line: 3, lines: [{ n: 3, text: 'String hint = "未获取到平台应用对象";' }], total: 1, truncated: false }
  record.opened.length = 0
  const panel = await mount(panelBody.Component, panelProps)
  const segment = button(panel.node, 't:textTab')
  if (segment === undefined) textError = 'no Text segment'
  else {
    segment.props.onClick()
    let view = await panel.settle()
    const input = nodes(view).find((candidate) => candidate.type === 'input' && candidate.props.placeholder === 't:textPlaceholder')
    if (input === undefined) textError = 'the Text view did not render its box'
    else {
      input.props.onChange({ target: { value: '未获取到' } })
      await panel.settle()
      await new Promise((resolve) => setTimeout(resolve, 420))
      view = await panel.settle()
      textText = text(view)
      textCalls = record.requests.filter((call) => call.path === '/index/text')
      const first = textCalls[textCalls.length - 1]
      if (first === undefined) textError = '/index/text was not requested'
      else if (first.body === null || first.body.query !== '未获取到' || first.body.caseSensitive !== false || first.body.regex !== false) {
        textError = `bad body ${JSON.stringify(first.body)}`
      } else if (!/Message\.java/.test(textText) || !/未获取到平台应用对象/.test(textText)) textError = 'match rows not rendered'
      else {
        const caseToggle = nodes(view).find((candidate) => candidate.type === 'button' && text(candidate) === 't:textCase')
        if (caseToggle === undefined) textError = 'no match-case toggle'
        else {
          caseToggle.props.onClick()
          await panel.settle()
          await new Promise((resolve) => setTimeout(resolve, 420))
          view = await panel.settle()
          const afterCase = record.requests.filter((call) => call.path === '/index/text').pop()
          if (afterCase === undefined || afterCase.body === null || afterCase.body.caseSensitive !== true) {
            textError = `the match-case toggle did not travel: ${JSON.stringify(afterCase && afterCase.body)}`
          } else {
            const regexToggle = nodes(view).find((candidate) => candidate.type === 'button' && text(candidate) === 't:textRegex')
            if (regexToggle === undefined) textError = 'no regex toggle'
            else {
              regexToggle.props.onClick()
              await panel.settle()
              await new Promise((resolve) => setTimeout(resolve, 420))
              view = await panel.settle()
              const afterRegex = record.requests.filter((call) => call.path === '/index/text').pop()
              if (afterRegex === undefined || afterRegex.body === null || afterRegex.body.regex !== true) {
                textError = `the regex toggle did not travel: ${JSON.stringify(afterRegex && afterRegex.body)}`
              } else {
                const row = nodes(view).find((candidate) => candidate.props?.title === 'src/main/java/demo/Message.java:3:18')
                if (row === undefined) textError = 'no row to open'
                else {
                  row.props.onDoubleClick()
                  await panel.settle()
                  await new Promise((resolve) => setTimeout(resolve, 60))
                  const opened = record.opened.filter((entry) => entry.kind === 'idea-file').pop()
                  if (opened === undefined) textError = 'the row did not open a file tab'
                  else if (opened.params.line !== 3) textError = `opened line ${opened.params.line}`
                }
              }
            }
          }
        }
      }
    }
  }
} catch (cause) {
  textError = String(cause && cause.message ? cause.message : cause)
}
check('the Text view searches file contents and opens a hit on its line', textError === '', `${textError} | text=${textText.slice(-300)} | calls=${JSON.stringify(textCalls.map((call) => call.body))}`)

// A cold workspace: the host answers /index/files and /index/text with `pending`
// while it walks the tree, so the view must ask again instead of showing "no
// files" once and stopping (the walk used to happen inside the request).
let pendingError = ''
let pendingFirst = ''
const fileReplyBefore = replies['/index/files']
try {
  let fileCalls = 0
  replies['/index/files'] = async () => {
    fileCalls += 1
    if (fileCalls === 1) return { state: 'building', pending: true, results: [], total: 0, truncated: false, ms: 0 }
    return { state: 'ready', pending: false, results: [{ file: 'src/Cold.java', size: 3, mtimeMs: 1, score: 900 }], total: 1, truncated: false, ms: 1 }
  }
  const panel = await mount(panelBody.Component, panelProps)
  const segment = button(panel.node, 't:filesTab')
  if (segment === undefined) pendingError = 'no Files segment'
  else {
    segment.props.onClick()
    const withInput = await panel.settle()
    const input = nodes(withInput).find((candidate) => candidate.type === 'input' && candidate.props.placeholder === 't:filePlaceholder')
    if (input === undefined) pendingError = 'no file search input'
    else {
      input.props.onChange({ target: { value: 'Cold' } })
      await panel.settle()
      await new Promise((resolve) => setTimeout(resolve, 320))
      const first = await panel.settle()
      pendingFirst = text(first)
      if (pendingFirst.includes('t:noFiles')) pendingError = 'the view gave up while the host was still walking'
      await new Promise((resolve) => setTimeout(resolve, 900))
      const later = text(await panel.settle())
      if (pendingError === '' && !/Cold\.java/.test(later)) pendingError = `the re-poll never rendered the listing: ${later.slice(-160)}`
      else if (fileCalls < 2) pendingError = `only ${String(fileCalls)} request(s)`
    }
  }
} catch (cause) {
  pendingError = String(cause && cause.message ? cause.message : cause)
} finally {
  replies['/index/files'] = fileReplyBefore
}
check('a cold file listing is polled instead of reported as empty', pendingError === '', `${pendingError} | first=${pendingFirst.slice(-160)}`)

// Search Everywhere: the double-Shift gesture opens the panel in the merged
// view, and typing there groups classes, files and recent files together.
let everywhereError = ''
let everywhereText = ''
let everywhereOpened = 0
try {
  record.opened.length = 0
  const panel = await mount(panelBody.Component, panelProps)
  // One Shift, then one inside a text field: neither is the gesture.
  dispatchKey({ key: 'Shift', shiftKey: true })
  await panel.settle()
  dispatchKey({ key: 'Shift', shiftKey: true, target: { tagName: 'INPUT', isContentEditable: false } })
  await panel.settle()
  const afterNoise = record.opened.length
  await new Promise((resolve) => setTimeout(resolve, 500))
  dispatchKey({ key: 'Shift', shiftKey: true })
  dispatchKey({ key: 'Shift', shiftKey: true })
  let view = await panel.settle()
  await new Promise((resolve) => setTimeout(resolve, 320))
  view = await panel.settle()
  const input = nodes(view).find((candidate) => candidate.type === 'input' && candidate.props.placeholder === 't:everywherePlaceholder')
  const emptyText = text(view)
  if (input === undefined) everywhereError = 'double Shift did not switch the view'
  else if (!emptyText.includes('t:everywhereRecent') || !emptyText.includes('Recent.java')) everywhereError = `recent group missing before typing (text=${JSON.stringify(emptyText.slice(0, 160))})`
  else {
    input.props.onChange({ target: { value: 'Hello' } })
    await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    view = await panel.settle()
    everywhereText = text(view)
    everywhereOpened = record.opened.length
    if (afterNoise !== 0) everywhereError = 'a single Shift opened the panel'
    else if (!everywhereText.includes('t:everywhereClasses') || !everywhereText.includes('HelloService')) everywhereError = 'class group missing'
    else if (!everywhereText.includes('t:everywhereFiles') || !everywhereText.includes('HelloGuide.md')) everywhereError = 'file group missing'
    else if (!record.opened.some((entry) => entry.kind === 'idea-search')) everywhereError = 'the panel was not opened'
  }
} catch (cause) {
  everywhereError = String(cause && cause.message ? cause.message : cause)
}
check('double Shift opens the merged search everywhere view', everywhereError === '', `${everywhereError} | text=${everywhereText.slice(-240)} | opened=${String(everywhereOpened)}`)

// The gesture can arrive while the panel is not mounted (a closed tab): the tab
// opens after the request, so the panel must catch up on mount instead of
// silently landing on the class view.
let catchUpError = ''
let catchUpText = ''
try {
  replies['/recent/list'] = {
    root: 'D:/repo',
    entries: [{ file: 'src/Recent.java', line: 3, name: 'Recent', fqcn: 'demo.Recent', kind: 'class' }],
  }
  // Close every open panel: the gesture now lands with no listener alive, the
  // way it does when the sidebar tab is closed.
  disposeAll()
  dispatchKey({ key: 'Shift', shiftKey: true })
  dispatchKey({ key: 'Shift', shiftKey: true })
  const late = await mount(panelBody.Component, panelProps)
  await new Promise((resolve) => setTimeout(resolve, 320))
  const finalNode = await late.settle()
  catchUpText = text(finalNode)
  const input = nodes(finalNode).find((candidate) => candidate.type === 'input' && candidate.props.placeholder === 't:everywherePlaceholder')
  if (late.error !== '') catchUpError = late.error
  else if (input === undefined) catchUpError = 'the panel opened on the class view after a double Shift with the tab closed'
  else if (!catchUpText.includes('t:everywhereRecent')) catchUpError = 'the merged view rendered without its recent group'
} catch (cause) {
  catchUpError = String(cause && cause.message ? cause.message : cause)
}
check('a panel that mounts after the gesture still lands on the merged view', catchUpError === '', `${catchUpError} | text=${catchUpText.slice(-200)}`)

// A cold workspace answers the class half with `state: 'building'` and no rows.
// The merged view has to keep asking until the index is ready; polling on the file
// flag alone left the Classes group empty for ever.
let classPollError = ''
let classPolls = 0
try {
  disposeAll()
  const readySearch = replies['/index/search']
  replies['/index/search'] = async () => {
    classPolls += 1
    return classPolls === 1
      ? { state: 'building', progress: 0, rebuilding: true, results: [], total: 0 }
      : readySearch
  }
  try {
    dispatchKey({ key: 'Shift', shiftKey: true })
    dispatchKey({ key: 'Shift', shiftKey: true })
    const panel = await mount(panelBody.Component, panelProps)
    let node = await panel.settle()
    const box = nodes(node).find((candidate) => candidate.type === 'input' && candidate.props.placeholder === 't:everywherePlaceholder')
    if (box === undefined) classPollError = 'the merged view did not open'
    else {
      box.props.onChange({ target: { value: 'Hello' } })
      await panel.settle()
      await new Promise((resolve) => setTimeout(resolve, 380))
      node = await panel.settle()
      const whileBuilding = text(node)
      await new Promise((resolve) => setTimeout(resolve, 900))
      node = await panel.settle()
      if (whileBuilding.includes('HelloService')) classPollError = 'a building reply already rendered class rows'
      else if (!text(node).includes('HelloService')) classPollError = `the merged view never retried the class half (${String(classPolls)} request(s))`
      else if (classPolls < 2) classPollError = `the class half was asked once only (${String(classPolls)})`
    }
  } finally {
    replies['/index/search'] = readySearch
  }
} catch (cause) {
  classPollError = String(cause && cause.message ? cause.message : cause)
}
check('the merged view retries a class half that is still building', classPollError === '', classPollError)

// Coming back to the panel: switching tabs unmounts it, and the panel is
// supposed to restore the search the user left — including its rows, without
// asking the host the same question again.
let memoryError = ''
try {
  record.opened.length = 0
  const first = await mount(panelBody.Component, panelProps)
  let node = await first.settle()
  const box = nodes(node).find((candidate) => candidate.type === 'input')
  if (box === undefined) memoryError = 'no search box on the first mount'
  else {
    box.props.onChange({ target: { value: 'Hello' } })
    await first.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    node = await first.settle()
    const asked = record.requests.filter((entry) => entry.path === '/index/search').length
    first.dispose()
    const again = await mount(panelBody.Component, panelProps, 10, { keepState: true })
    node = await again.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    node = await again.settle()
    const askedAgain = record.requests.filter((entry) => entry.path === '/index/search').length
    const restored = nodes(node).find((candidate) => candidate.type === 'input')
    if (asked === 0) memoryError = 'the first search never reached the host'
    else if (restored === undefined || restored.props.value !== 'Hello') memoryError = `restored value ${restored && restored.props.value}`
    else if (!text(node).includes('HelloService')) memoryError = 'the results did not come back with the query'
    else if (askedAgain !== asked) memoryError = `coming back re-ran the search (${asked} → ${askedAgain} requests)`
  }
} catch (cause) {
  memoryError = String(cause && cause.message ? cause.message : cause)
}
check('a remounted panel restores the query and its results', memoryError === '', memoryError)

// The refresh control must still reach the host, even though the same query is
// remembered: that is the difference between "remembered" and "stale".
let refreshError = ''
try {
  const panel = await mount(panelBody.Component, panelProps, 10, { keepState: true })
  let node = await panel.settle()
  const before = record.requests.filter((entry) => entry.path === '/index/search').length
  const button = nodes(node).find((candidate) => candidate.type === 'button'
    && (candidate.props.title === 't:refresh' || candidate.props['aria-label'] === 't:refresh'))
  if (button === undefined) refreshError = 'no refresh button'
  else if (button.props.disabled === true) refreshError = 'the refresh button is disabled at rest'
  else {
    button.props.onClick()
    await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    node = await panel.settle()
    const after = record.requests.filter((entry) => entry.path === '/index/search').length
    if (after !== before + 1) refreshError = `refresh did not re-run the query (${before} → ${after})`
  }
} catch (cause) {
  refreshError = String(cause && cause.message ? cause.message : cause)
}
check('the refresh control re-runs a remembered query', refreshError === '', refreshError)

// A remembered page is a fresh answer: the failure of a *later* query must not stay
// in the footer beside it. Two queries, one failure, then back to the good page.
let staleErrorError = ''
let staleErrorDetail = ''
try {
  const normalSearch = replies['/index/search']
  replies['/index/search'] = async (request) => {
    if (request !== undefined && request.body !== undefined && request.body.query === 'Boom') {
      throw new Error('the host refused this query')
    }
    return normalSearch
  }
  const panel = await mount(panelBody.Component, panelProps)
  const typeInto = async (value) => {
    let node = await panel.settle()
    const box = nodes(node).find((candidate) => candidate.type === 'input')
    if (box === undefined) return ''
    box.props.onChange({ target: { value } })
    await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    node = await panel.settle()
    return text(node)
  }
  const good = await typeInto('Hello')
  const failed = await typeInto('Boom')
  const restored = await typeInto('Hello')
  staleErrorDetail = `failed=${failed.includes('refused')} restored=${restored.includes('refused')}`
  if (!good.includes('HelloService')) staleErrorError = 'the first query never rendered'
  else if (!failed.includes('refused')) staleErrorError = 'the failure never reached the footer'
  else if (!restored.includes('HelloService')) staleErrorError = 'the remembered page did not come back'
  else if (restored.includes('refused')) staleErrorError = 'the stale error survived the remembered page'
  replies['/index/search'] = normalSearch
} catch (cause) {
  staleErrorError = String(cause && cause.message ? cause.message : cause)
}
check('a remembered page drops the error of a later query', staleErrorError === '', `${staleErrorError} | ${staleErrorDetail}`)

// Levelling: the same button must not stay disabled when a request is abandoned.
// The flag that disables it is cleared by the effect that owns it, so leaving the
// search view mid-flight — a slow host and a click on Git — must not leave the
// header's only refresh affordance dead.
let abandonError = ''
let abandonDetail = ''
try {
  const normalSearch = replies['/index/search']
  replies['/index/search'] = async () => {
    await new Promise((resolve) => setTimeout(resolve, 600))
    return normalSearch
  }
  const panel = await mount(panelBody.Component, panelProps)
  const findRefresh = (candidate) => nodes(candidate).find((node) => node.type === 'button'
    && (node.props.title === 't:refresh' || node.props['aria-label'] === 't:refresh'))
  let node = await panel.settle()
  const box = nodes(node).find((candidate) => candidate.type === 'input')
  if (box === undefined) abandonError = 'no search box'
  else {
    box.props.onChange({ target: { value: 'Slow' } })
    await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 260))
    node = await panel.settle()
    const inFlight = findRefresh(node)
    if (inFlight === undefined) abandonError = 'no refresh button while a search runs'
    else if (inFlight.props.disabled !== true) abandonError = 'the refresh button is not disabled while a search runs'
    else {
      const gitSegment = button(node, 't:gitTab')
      if (gitSegment === undefined) abandonError = 'no Git segment'
      else {
        gitSegment.props.onClick()
        await panel.settle()
        // Let the abandoned reply land and be dropped.
        await new Promise((resolve) => setTimeout(resolve, 700))
        node = await panel.settle()
        const after = findRefresh(node)
        abandonDetail = after === undefined ? 'no button' : `disabled=${String(after.props.disabled)}`
        if (after === undefined) abandonError = 'the header lost its refresh button'
        else if (after.props.disabled === true) abandonError = 'the refresh button stayed disabled after the view changed mid-search'
      }
    }
  }
  replies['/index/search'] = normalSearch
} catch (cause) {
  abandonError = String(cause && cause.message ? cause.message : cause)
}
check('abandoning a search does not leave the refresh control disabled', abandonError === '', `${abandonError} | ${abandonDetail}`)

// The hierarchy tab: supertypes on top, subtypes indented below, unresolved
// names called out, and a click drills into a new hierarchy tab.
let hierarchyError = ''
let hierarchyText = ''
let drilled = false
try {
  record.opened.length = 0
  const view = await mount(hierarchyBody.Component, {
    t: (key) => `t:${key}`,
    useTabInfo: () => ({ tab: { navigation: { params: { root: 'D:/repo', fqcn: 'demo.Hello', name: 'Hello' } } } }),
  })
  hierarchyText = text(view.node)
  if (view.error !== '') hierarchyError = view.error
  else if (!hierarchyText.includes('t:supertypes') || !hierarchyText.includes('Base')) hierarchyError = 'supertypes missing'
  else if (!hierarchyText.includes('t:subtypes') || !hierarchyText.includes('HelloKid')) hierarchyError = 'subtypes missing'
  else if (!hierarchyText.includes('t:unresolvedSupertypes')) hierarchyError = 'unresolved supertypes missing'
  const row = nodes(view.node).find((candidate) => candidate.type === 'button' && text(candidate).includes('HelloKid'))
  if (row === undefined) hierarchyError = hierarchyError || 'no subtype row'
  else {
    row.props.onClick()
    drilled = record.opened.some((entry) => entry.kind === 'idea-hierarchy'
      && entry.params && entry.params.fqcn === 'demo.HelloKid')
  }
} catch (cause) {
  hierarchyError = String(cause && cause.message ? cause.message : cause)
}
check('the hierarchy tab lists supertypes, subtypes and unresolved names', hierarchyError === '', `${hierarchyError} | text=${hierarchyText.slice(-240)}`)
check('clicking a subtype drills into another hierarchy tab', drilled)

// The picker: right-clicking a class asks which implementation to open instead
// of jumping straight to a tab. Filtering narrows it; Enter opens the choice.
let pickerError = ''
let pickerText = ''
let pickedFqcn = ''
let pickedFile = ''
let pickedLine = null
try {
  record.opened.length = 0
  const panel = await mount(panelBody.Component, panelProps)
  let node = await panel.settle()
  const box = nodes(node).find((candidate) => candidate.type === 'input')
  if (box === undefined) pickerError = 'no search box'
  else {
    box.props.onChange({ target: { value: 'Hello' } })
    await panel.settle()
    await new Promise((resolve) => setTimeout(resolve, 320))
    node = await panel.settle()
    const target = nodes(node).find((candidate) => candidate.type === 'button'
      && typeof candidate.props.onContextMenu === 'function'
      && text(candidate).includes('Hello'))
    if (target === undefined) pickerError = 'no result row with a context menu'
    else {
      target.props.onContextMenu({ preventDefault() {}, clientX: 20, clientY: 20 })
      node = await panel.settle()
      const action = nodes(node).find((candidate) => candidate.type === 'button' && text(candidate).includes('t:hierarchyAction'))
      if (action === undefined) pickerError = 'the context menu has no show-implementations item'
      else {
        action.props.onClick()
        node = await panel.settle()
        pickerText = text(node)
        const opened = nodes(node).some((candidate) => candidate.props && candidate.props['data-idea-picker'] === '1')
        if (pickerError === '' && !opened) pickerError = 'no picker was shown'
        else if (record.opened.length > 0) pickerError = 'the menu opened a tab without asking'
        const filter = nodes(node).find((candidate) => candidate.type === 'input' && candidate.props['aria-label'] === 't:pickerPlaceholder')
        if (pickerError === '' && filter === undefined) pickerError = 'the picker has no filter box'
        else if (pickerError === '') {
          filter.props.onChange({ target: { value: 'kid' } })
          node = await panel.settle()
          const row = nodes(node).find((candidate) => candidate.type === 'button' && String(candidate.props.title || '').includes('demo.HelloKid'))
          if (row === undefined) pickerError = 'filtering did not narrow to HelloKid'
          else {
            row.props.onClick()
            node = await panel.settle()
            // Picking a row opens that class's source, the way IDEA's Go To
            // Implementation lands on the implementation, not on another graph.
            const openedFile = record.opened.find((entry) => entry.kind === 'idea-file')
            pickedFqcn = openedFile && openedFile.params ? openedFile.params.fqcn : ''
            pickedFile = openedFile && openedFile.params ? String(openedFile.params.file || '') : ''
            pickedLine = openedFile && openedFile.params ? openedFile.params.line : null
            if (pickedFqcn !== 'demo.HelloKid') pickerError = `opened ${pickedFqcn || 'nothing'} instead`
            else if (!pickedFile.endsWith('HelloKid.java')) pickerError = `opened ${pickedFile || 'no file'} instead`
            else if (pickedLine !== 5) pickerError = `opened at line ${String(pickedLine)} instead of 5`
            else if (record.opened.some((entry) => entry.kind === 'idea-hierarchy')) pickerError = 'the pick opened a hierarchy tab'
            else if (nodes(node).some((candidate) => candidate.props && candidate.props['data-idea-picker'] === '1')) pickerError = 'the picker stayed open'
          }
        }
      }
    }
  }
} catch (cause) {
  pickerError = String(cause && cause.message ? cause.message : cause)
}
check('the show-implementations menu asks before opening a tab', pickerError === '', `${pickerError} | text=${pickerText.slice(-200)}`)
check('the picker opens the chosen type as source', pickedFqcn === 'demo.HelloKid' && pickedFile.endsWith('HelloKid.java') && pickedLine === 5, `${pickedFqcn} ${pickedFile}:${String(pickedLine)}`)

// The graph is still reachable — from the picker row's own context menu, so
// opening source by default did not take the hierarchy away.
let pickerMenuError = ''
let pickerMenuFqcn = ''
try {
  record.opened.length = 0
  const panel = await mount(panelBody.Component, panelProps)
  let node = await panel.settle()
  const box = nodes(node).find((candidate) => candidate.type === 'input')
  box.props.onChange({ target: { value: 'Hello' } })
  await panel.settle()
  await new Promise((resolve) => setTimeout(resolve, 320))
  node = await panel.settle()
  const target = nodes(node).find((candidate) => candidate.type === 'button'
    && typeof candidate.props.onContextMenu === 'function'
    && text(candidate).includes('Hello'))
  target.props.onContextMenu({ preventDefault() {}, clientX: 20, clientY: 20 })
  node = await panel.settle()
  const action = nodes(node).find((candidate) => candidate.type === 'button' && text(candidate).includes('t:hierarchyAction'))
  action.props.onClick()
  node = await panel.settle()
  const filter = nodes(node).find((candidate) => candidate.type === 'input' && candidate.props['aria-label'] === 't:pickerPlaceholder')
  filter.props.onChange({ target: { value: 'kid' } })
  node = await panel.settle()
  const row = nodes(node).find((candidate) => candidate.type === 'button' && String(candidate.props.title || '').includes('demo.HelloKid'))
  if (row === undefined) pickerMenuError = 'filtering did not narrow to HelloKid'
  else {
    row.props.onContextMenu({ preventDefault() {}, clientX: 20, clientY: 20 })
    node = await panel.settle()
    const item = nodes(node).find((candidate) => candidate.type === 'button' && text(candidate).includes('t:hierarchyAction'))
    if (item === undefined) pickerMenuError = 'the picker row has no hierarchy item'
    else {
      item.props.onClick()
      node = await panel.settle()
      const openedTab = record.opened.find((entry) => entry.kind === 'idea-hierarchy')
      pickerMenuFqcn = openedTab && openedTab.params ? openedTab.params.fqcn : ''
      if (pickerMenuFqcn !== 'demo.HelloKid') pickerMenuError = `opened ${pickerMenuFqcn || 'nothing'} instead`
    }
  }
} catch (cause) {
  pickerMenuError = String(cause && cause.message ? cause.message : cause)
}
check('a picker row still offers its hierarchy', pickerMenuError === '', pickerMenuError)

// Environment check: a healthy install says nothing, a broken one says what and
// how to fix it — the difference between "empty panel" and "install git".
let envClean = null
let envShown = ''
try {
  const panel = await mount(panelBody.Component, panelProps)
  envClean = nodes(panel.node).some((candidate) => candidate.props && candidate.props['data-idea-env'] === '1')
  envReply = {
    ok: false,
    checks: [
      { id: 'node', status: 'ok', required: true, data: { version: 'v22.0.0', platform: 'win32/x64' } },
      { id: 'git', status: 'warn', required: false, data: {}, fix: 'winget install --id Git.Git -e --source winget' },
      { id: 'cache', status: 'warn', required: false, data: { dir: 'C:/tmp/x', reason: 'EACCES' } },
    ],
    node: 'v22.0.0',
    platform: 'win32/x64',
  }
  const broken = await mount(panelBody.Component, panelProps)
  envShown = text(broken.node)
} catch (cause) {
  envShown = String(cause && cause.message ? cause.message : cause)
}
check('a healthy environment shows no banner', envClean === false, 'banner rendered without issues')
check('a broken environment names the issue and its fix', /t:envTitle/.test(envShown) && /winget install/.test(envShown) && /t:env_cache/.test(envShown), envShown.slice(-200))

// Enabling the plugin again on a page that still carries the sheet — a reload that
// kept the DOM, a hot update — must replace it rather than stack a second copy.
// Placed last with the headless check below: it re-applies the bundle.
const staleSheet = globalThis.document.createElement('style')
staleSheet.setAttribute('data-dsh-idea-plugin', 'scroll')
staleSheet.textContent = '/* a sheet from an earlier enable */'
globalThis.document.head.appendChild(staleSheet)
let reapplyError = ''
try {
  bundle.apply(ctx)
} catch (cause) {
  reapplyError = String(cause && cause.message ? cause.message : cause)
}
const sheetsAfter = headChildren.filter((node) => node.attributes && node.attributes['data-dsh-idea-plugin'] === 'scroll')
check(
  're-enabling replaces a stale sheet instead of stacking one',
  reapplyError === '' && sheetsAfter.length === 1 && sheetsAfter[0] !== staleSheet && staleSheet.parentNode === null,
  reapplyError || `sheets=${sheetsAfter.length} staleAttached=${String(staleSheet.parentNode !== null)}`,
)
staleSheet.remove()
headChildren.length = 0

// Refusal path of the scroll skin: a host whose document has no `head` (an
// embedded webview, an older shell) must keep a working panel instead of failing
// at enable time. Last check on purpose — it re-applies the bundle, which rebinds
// the module's own host context.
const realHead = globalThis.document.head
globalThis.document.head = undefined
const headBefore = headChildren.length
let headlessError = ''
try {
  bundle.apply({
    locale: { register() { return () => {} }, bind() { return (key) => `t:${key}` } },
    logger: { warn() {}, info() {} },
    effect(register) { return register() },
    sidebarRightTabs: { register() { return () => {} } },
    sidebarRight: { openTab() {} },
    shortcuts: { register() { return () => {} } },
    slots: { inject(name, register) { return register() }, register() { return () => {} } },
  })
} catch (cause) {
  headlessError = String(cause && cause.message ? cause.message : cause)
} finally {
  globalThis.document.head = realHead
}
check(
  'the scroll skin is optional when the host has no head',
  headlessError === '' && headChildren.length === headBefore,
  headlessError === '' ? `head grew by ${String(headChildren.length - headBefore)}` : headlessError,
)

if (failures.length > 0) {
  console.log(`\n${failures.length} check(s) failed`)
  process.exitCode = 1
} else {
  console.log('\nall checks passed')
}
