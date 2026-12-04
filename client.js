/**
 * dsh-idea-plugin browser half.
 *
 * Registers one right-sidebar tab type (`idea-search`) with a guide entry, and
 * the panel body that talks to the host half over `/dsh-idea-plugin/api`.
 *
 * Framework contract used here:
 * - A client bundle registers a lazy factory whose id equals the package name.
 * - `inject` lists the services this half needs; the panel renders only when
 *   they exist.
 * - Every registration goes inside `ctx.effect(...)` so unloading the plugin
 *   removes it.
 * - Tab types are registered in two stages: the static definition
 *   (`sidebarRightTabs.register`) and the body keyed by the definition id under
 *   `sidebar.right.pane.tab`.
 *
 * The panel is read-only: it searches the host's Java type index, previews a
 * file region, and shows Git state. Nothing here writes to the workspace.
 */
window.__ModuleLoader__.load({
  id: 'dsh-idea-plugin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'dsh-idea-plugin'
    const KIND = 'idea-search'
    /** One tab per opened file: `multiple` pages need their own kind + id. */
    const FILE_KIND = 'idea-file'
    const FILE_ID = 'dsh-idea-plugin-file'
    const API = '/dsh-idea-plugin/api'
    /** How long typing must pause before a query is sent. */
    const DEBOUNCE_MS = 220
    /** How often to re-ask while the host is still building the index. */
    const BUILD_POLL_MS = 600
    /** Row height of the code viewer, in pixels (used to scroll to a line). */
    const CODE_LINE_HEIGHT = 22
    /** Page sizes the result list offers; the host accepts up to 500 per page. */
    const PAGE_SIZES = [50, 100, 200, 500]
    const DEFAULT_PAGE_SIZE = 100
    /** Recent files asked for by one query. */
    const RECENT_KEPT = 60
    /** Rows each group of the merged "search everywhere" view shows. */
    const EVERYWHERE_KEPT = 8
    /**
     * Above this many files, "Expand all" asks first: unfolding a few thousand
     * rows in one frame is a visible stall, and the user asked for a tree, not
     * for the whole workspace at once.
     */
    const FILE_EXPAND_ASK = 400
    /** One tab per hierarchy: `multiple` pages need their own kind + id. */
    const HIERARCHY_KIND = 'idea-hierarchy'
    const HIERARCHY_ID = 'dsh-idea-plugin-hierarchy'
    /** Two Shift presses closer than this open search everywhere (IDEA's gesture). */
    const SHIFT_WINDOW_MS = 400
    /** Declaration-kind tabs above the results, in the order they are shown. */
    const KIND_FILTERS = ['class', 'interface', 'enum', 'annotation']
    /** How long the result list waits before fetching the preview of a new row. */
    const PREVIEW_DEBOUNCE_MS = 80
    /**
     * Text search scans the workspace, so it waits longer than a class query:
     * a user typing a sentence should not launch a scan per keystroke.
     */
    const TEXT_DEBOUNCE_MS = 320
    /**
     * Budget for one "scan the rest" request. Longer than the default 8 s because
     * the user asked for it by clicking, but still short enough that the host
     * answers while the panel shows its spinner.
     */
    const TEXT_MORE_BUDGET_MS = 20000
    /** Set in `apply`; the panel body has no `ctx` of its own to open tabs with. */
    let hostContext = null
    /** Last seeded view/root, so a new tab opens on the same workspace. */
    const seedStore = { project: null }

    /**
     * What the panel showed when its tab was last active. The pane remounts a tab
     * body when you switch back to it (opening a file is enough), which would
     * otherwise drop the query and land you on an empty search view. Only the
     * inputs live here; the rows of the last class search live in `searchMemory`,
     * so nothing is written to disk.
     */
    const panelMemory = {
      view: 'search',
      query: '',
      kindFilter: '',
      page: 0,
      pageSize: DEFAULT_PAGE_SIZE,
      fileQuery: '',
      filePage: 0,
      filePageSize: DEFAULT_PAGE_SIZE,
      /**
       * `'list' | 'dir' | 'module'` — how the Files view groups, plus the folders
       * the user opened from the default (everything folded). IDEA's project view
       * remembers the shape, so this does: reopening a file and coming back should
       * not re-expand every folder. Storing the *open* folders rather than the
       * closed ones is what makes "folded by default" the zero value.
       */
      fileMode: 'list',
      fileExpanded: [],
      recentQuery: '',
      everywhereQuery: '',
      textQuery: '',
      textCase: false,
      textRegex: false,
    }

    /**
     * The last answered class search, so going back to the panel paints the rows
     * the user already waited for instead of asking the host the same question
     * again. `key` is the question (session, query, filter, page, page size) and
     * `root` the workspace it was answered for; a mismatch on either side is a
     * miss and falls through to a real search.
     *
     * Only one page is kept: the panel shows one page at a time, and a session
     * can walk through many queries, so an unbounded map would be a leak. An
     * explicit refresh forgets it (see `refresh`).
     */
    const searchMemory = {
      key: '',
      root: '',
      data: null,
      results: [],
      total: 0,
      otherKinds: 0,
    }

    /** The identity of one class-search question. */
    function searchKeyOf(parts) {
      return parts.map((part) => String(part ?? '')).join('\u0000')
    }

    /** Drop the remembered page, so the next effect run reaches the host. */
    function forgetSearchMemory() {
      searchMemory.key = ''
      searchMemory.root = ''
      searchMemory.data = null
      searchMemory.results = []
      searchMemory.total = 0
      searchMemory.otherKinds = 0
    }

    /**
     * Fold a "scan the rest" reply into the page already on screen.
     *
     * The host scans a workspace in budget-sized pieces, so a big project is
     * covered by several replies. Each piece is a *continuation*, not a new
     * answer: the rows are appended, a hit that both pieces report (the cursor
     * points at the file whose matches were cut off) is kept once, and the scan
     * counters add up so the coverage line keeps telling the truth.
     *
     * @param {any} current - the reply the panel is showing.
     * @param {any} incoming - the reply to fold in.
     * @param {number} cursor - the index the continuation started at.
     * @returns {any}
     */
    function mergeTextReply(current, incoming, cursor) {
      if (current === null || current === undefined) return incoming
      if (incoming === null || incoming === undefined) return current
      // A cold listing answers `pending` with an empty page while the walk it
      // started is still running. Folding that in would wipe `next` and `partial`
      // and pass an unscanned workspace off as a finished one.
      if (incoming.pending === true) return current
      const seen = new Set()
      const matches = []
      for (const match of [...(current.matches ?? []), ...(incoming.matches ?? [])]) {
        const key = `${match.file}:${match.line}:${match.column}`
        if (seen.has(key)) continue
        seen.add(key)
        matches.push(match)
      }
      const matchedFiles = new Set(matches.map((match) => match.file)).size
      // `covered` advances the cursor, so summing it never counts a file twice.
      // The cursor index is how much the pages before this one had covered. A
      // listing that refreshed between the pages can move that position past the
      // new total, which must not be printed as "11 / 10".
      const covered = (Number(cursor) || 0) + (Number(incoming.covered ?? incoming.files) || 0)
      const totalFiles = Number(incoming.totalFiles) || 0
      return {
        ...incoming,
        matches,
        total: matches.length,
        files: totalFiles > 0 ? Math.min(totalFiles, covered) : covered,
        fileCapped: (Number(current.fileCapped) || 0) + (Number(incoming.fileCapped) || 0),
        matchedFiles,
        // A page that hit the 300-match cap stopped mid-file, so "more matches are
        // in the files already read" is a fact about *this* page; after a page that
        // reached the end there is nothing more and the line would be stale.
        capped: incoming.capped === true && incoming.next !== null && incoming.next !== undefined,
        // Sticky: once the listing moved under the scan, no later page can make the
        // union complete, so the reply keeps saying so until a fresh scan replaces
        // it (the rescan button does exactly that).
        listingMoved: current.listingMoved === true || incoming.listingMoved === true,
        listingId: Number(incoming.listingId) || Number(current.listingId) || 0,
      }
    }

    /**
     * What every file tab we opened should draw, by token. The body and the title
     * seat both read it, so a file opens even if the tab record's navigation
     * params are not reachable from the component.
     *
     * Bounded: a session can open hundreds of tabs, and each payload holds no
     * file content, but an unbounded map in a long-lived page is still a leak.
     * The oldest entries are dropped first; a closed tab's token then falls back
     * to its own navigation params.
     */
    const FILE_TARGETS_KEPT = 200
    const openFiles = new Map()
    let openFilesToken = 0

    /** Remember one file target; the token travels in the tab's `params`. */
    function rememberFile(payload) {
      openFilesToken += 1
      openFiles.set(openFilesToken, payload)
      while (openFiles.size > FILE_TARGETS_KEPT) {
        const oldest = openFiles.keys().next()
        if (oldest.done === true) break
        openFiles.delete(oldest.value)
      }
      return openFilesToken
    }

    /** The target to draw: this tab's token, then its params, then the latest open. */
    function filePayloadOf(params) {
      const token = params !== null && typeof params === 'object' && typeof params.token === 'number' ? params.token : 0
      const stored = openFiles.get(token)
      if (stored !== undefined) return stored
      if (params !== null && typeof params === 'object' && typeof params.file === 'string' && params.file !== '') return params
      return openFilesToken > 0 ? openFiles.get(openFilesToken) ?? null : null
    }

    /**
     * Open the inheritance hierarchy of one declaration in its own tab. Both the
     * search views and the file tab use it, so it takes the workspace explicitly
     * instead of reading the panel's state.
     * @param {{ name?: string, fqcn?: string, file?: string, line?: number, kind?: string }} type
     * @param {{ root?: string, sessionId?: string }} target
     */
    function openHierarchyTab(type, target = {}) {
      if (type === undefined || type === null) return false
      const right = hostContext?.sidebarRight
      if (right === undefined) return false
      const fqcn = typeof type.fqcn === 'string' ? type.fqcn : ''
      const name = typeof type.name === 'string' ? type.name : ''
      if (fqcn === '' && name === '') return false
      try {
        right.openTab(HIERARCHY_KIND, {
          params: {
            root: typeof target.root === 'string' ? target.root : '',
            sessionId: target.sessionId,
            fqcn,
            name,
            file: typeof type.file === 'string' ? type.file : '',
            line: Number.isInteger(type.line) ? type.line : 0,
            kind: typeof type.kind === 'string' ? type.kind : '',
          },
        })
        return true
      } catch (cause) {
        report('hierarchy tab', cause)
        return false
      }
    }

    /** Copy through the async clipboard, falling back to a hidden textarea. */
    async function copyText(text) {
      try {
        await navigator.clipboard.writeText(text)
        return true
      } catch { /* the fallback below */ }
      try {
        const area = document.createElement('textarea')
        area.value = text
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const copied = document.execCommand('copy')
        area.remove()
        return copied === true
      } catch {
        return false
      }
    }

    /** A transient "已复制…" line; the timer clears itself. */
    function useToast() {
      const [toast, setToast] = React.useState('')
      const timer = React.useRef(0)
      const show = React.useCallback((message) => {
        setToast(message)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => setToast(''), 1600)
      }, [])
      React.useEffect(() => () => { clearTimeout(timer.current) }, [])
      return { toast, show }
    }

    /** A small right-click menu: `open(event, items)` anchors it at the pointer. */
    function useContextMenu() {
      const [menu, setMenu] = React.useState(null)
      const open = React.useCallback((event, items) => {
        if (event !== null && typeof event === 'object' && typeof event.preventDefault === 'function') event.preventDefault()
        if (!Array.isArray(items) || items.length === 0) return
        const width = 200
        const height = 34 * items.length + 8
        const maxX = (window.innerWidth || 1024) - width - 8
        const maxY = (window.innerHeight || 768) - height - 8
        setMenu({
          x: Math.max(4, Math.min(event?.clientX ?? 0, maxX)),
          y: Math.max(4, Math.min(event?.clientY ?? 0, maxY)),
          items,
        })
      }, [])
      const close = React.useCallback(() => setMenu(null), [])
      React.useEffect(() => {
        if (menu === null) return undefined
        const onDown = () => close()
        const onKey = (event) => { if (event.key === 'Escape') close() }
        document.addEventListener('mousedown', onDown)
        document.addEventListener('scroll', onDown, true)
        document.addEventListener('keydown', onKey)
        return () => {
          document.removeEventListener('mousedown', onDown)
          document.removeEventListener('scroll', onDown, true)
          document.removeEventListener('keydown', onKey)
        }
      }, [menu, close])
      return { menu, open, close }
    }

    /** The name a declaration line declares (`class Foo`, `record Bar(...)`), if any. */
    function declaredName(text) {
      const match = /(?:^|[^\w$])(?:class|interface|enum|record|@interface)\s+([A-Za-z_$][\w$]*)/.exec(String(text ?? ''))
      return match === null ? '' : match[1]
    }

    /** One right-click menu item. */
    function menuItem(label, action) {
      return { label, action }
    }

    /** The floating menu itself; it dies on the first outside click, Esc, or scroll. */
    function ContextMenu(props) {
      const menu = props.menu
      const close = props.close
      if (menu === null) return null
      return h('div', {
        role: 'menu',
        style: { ...styles.menu, left: `${String(menu.x)}px`, top: `${String(menu.y)}px` },
        onMouseDown: (event) => { event.stopPropagation() },
        onContextMenu: (event) => { event.preventDefault() },
      }, menu.items.map((item, index) => h('button', {
        key: `menu:${String(index)}`,
        type: 'button',
        role: 'menuitem',
        style: styles.menuItem,
        onMouseEnter: (event) => { event.currentTarget.style.background = HOVER },
        onMouseLeave: (event) => { event.currentTarget.style.background = 'transparent' },
        onClick: () => {
          close()
          item.action()
        },
      }, item.label)))
    }

    /** Prefix every console line so a DSH log can be filtered by plugin. */
    const LOG = '[dsh-idea-plugin]'

    /**
     * Report a failed registration or render. The panel has no other error
     * surface, and pply must never throw out of ctx.effect.
     * @param {string} what - short label of the step that failed.
     * @param {unknown} cause - the thrown value.
     */
    function report(what, cause) {
      try {
        console.warn(LOG, what + ' failed', cause)
      } catch { /* logging must never break the panel */ }
    }

    /**
     * Fans "focus the search box" out to the mounted panel. The shortcut runs in
     * `apply`, outside the panel's React tree, so the two meet here rather than
     * through props. A request that arrives while no panel is mounted (the
     * shortcut opens a closed tab) sets `pending`, so the panel that mounts next
     * catches up instead of silently landing on the default view.
     * @type {{ version: number, pending: boolean, listeners: Set<() => void> }}
     */
    const focusRequests = { version: 0, pending: false, listeners: new Set() }

    /** Ask the mounted panel to switch to search and focus its input. */
    function requestSearchFocus() {
      focusRequests.version += 1
      if (focusRequests.listeners.size === 0) focusRequests.pending = true
      for (const listener of focusRequests.listeners) listener()
    }

    /**
     * The same fan-out for Ctrl+E: the shortcut is registered in `apply`, the
     * recent list lives inside the mounted panel, so the two meet here.
     * @type {{ version: number, pending: boolean, listeners: Set<() => void> }}
     */
    const recentRequests = { version: 0, pending: false, listeners: new Set() }

    /** Ask the mounted panel to switch to the recent-files view. */
    function requestRecentView() {
      recentRequests.version += 1
      if (recentRequests.listeners.size === 0) recentRequests.pending = true
      for (const listener of recentRequests.listeners) listener()
    }

    /**
     * The same fan-out for double Shift: the gesture is a document listener in
     * `apply`, the merged view lives inside the mounted panel.
     * @type {{ version: number, pending: boolean, listeners: Set<() => void> }}
     */
    const everywhereRequests = { version: 0, pending: false, listeners: new Set() }

    /** Ask the mounted panel to switch to search everywhere and focus its input. */
    function requestEverywhereView() {
      everywhereRequests.version += 1
      if (everywhereRequests.listeners.size === 0) everywhereRequests.pending = true
      for (const listener of everywhereRequests.listeners) listener()
    }

    /**
     * The same fan-out for Ctrl+Shift+F: the find-in-path shortcut is registered
     * in `apply`, the text view lives inside the mounted panel.
     * @type {{ version: number, pending: boolean, listeners: Set<() => void> }}
     */
    const textRequests = { version: 0, pending: false, listeners: new Set() }

    /** Ask the mounted panel to switch to the text-search view and focus its box. */
    function requestTextView() {
      textRequests.version += 1
      if (textRequests.listeners.size === 0) textRequests.pending = true
      for (const listener of textRequests.listeners) listener()
    }

    /** POST one JSON request to the host half and unwrap its error shape. */
    async function post(route, body) {
      const response = await fetch(`${API}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      })
      const data = await response.json().catch(() => ({}))
      if (!response.ok) {
        const error = data && data.error ? data.error : {}
        throw new Error(error.message || `HTTP ${response.status}`)
      }
      return data
    }

    // ---------------------------------------------------------------------
    // Presentation
    // ---------------------------------------------------------------------

    const MONO = 'var(--ds-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)'
    /**
     * The reading face for source code. JetBrains Mono first — it is what IDEA
     * itself ships, so a developer machine often has it — then the host's code font
     * (should it define one) and its mono variable, then the platform stack. Never a
     * proportional font for code.
     */
    const CODE_FONT = '"JetBrains Mono", var(--ds-font-code, var(--ds-font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, "Courier New", monospace))'
    const BORDER = 'var(--dsw-alias-border-l1, rgba(127, 127, 127, 0.20))'
    const LABEL = 'var(--dsw-alias-label-primary, inherit)'
    const LABEL_2 = 'var(--dsw-alias-label-secondary, rgba(200, 200, 200, 0.85))'
    const LABEL_3 = 'var(--dsw-alias-label-tertiary, rgba(160, 160, 160, 0.85))'
    const HOVER = 'var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12))'
    const ACTIVE = 'var(--dsw-alias-interactive-bg-active, rgba(127, 127, 127, 0.18))'
    const LAYER_1 = 'var(--dsw-alias-bg-layer-1, rgba(127, 127, 127, 0.06))'
    const LAYER_2 = 'var(--dsw-alias-bg-layer-2, rgba(127, 127, 127, 0.12))'

    /**
     * Class that opts an element into the plugin's own scrollbar skin. Only the
     * plugin's scroll regions carry it, so the rest of the GUI keeps the host's
     * bars untouched.
     */
    const SCROLL_CLASS = 'dsh-idea-scroll'

    /**
     * Scrollbar skin. Why it is a stylesheet and not inline styles: a bar is drawn
     * by the browser through `::-webkit-scrollbar` pseudo-elements, which React
     * cannot reach. Why it exists at all: the host's default bar is a thin overlay
     * in a mid tone that hides the moment the pointer leaves — fine for a list of
     * short labels, useless for the thing this panel is for, a 4000-line file in a
     * narrow sidebar where the bottom bar is the only way to see the rest of a long
     * line. So: a 12px lane that is always reserved (`scrollbar-gutter: stable`, no
     * reflow when content grows), a faintly tinted track, a solid rounded thumb with
     * a light border so it reads as a handle, and hover/active states that say the
     * bar is grabbable. Colours are mid-grey at several opacities, which is legible
     * on a light theme and on a dark one; `scrollbar-color` covers the engines that
     * prefer the standard properties instead of the WebKit pseudo-elements.
     */
    const SCROLL_CSS = [
      // Doubled class on the pseudo-elements: a host sheet that styles
      // `::-webkit-scrollbar` globally has the same specificity as a single class,
      // and document order would then decide. This wins regardless of order.
      '.dsh-idea-scroll{scrollbar-gutter:stable;overscroll-behavior:contain}',
      '.dsh-idea-scroll.dsh-idea-scroll::-webkit-scrollbar{width:12px;height:12px}',
      '.dsh-idea-scroll.dsh-idea-scroll::-webkit-scrollbar-track{background:rgba(127,127,127,.16)}',
      '.dsh-idea-scroll.dsh-idea-scroll::-webkit-scrollbar-thumb{background:rgba(127,127,127,.62);border-radius:6px;border:2px solid transparent;background-clip:content-box;min-height:36px;min-width:36px}',
      '.dsh-idea-scroll.dsh-idea-scroll::-webkit-scrollbar-thumb:hover{background:rgba(127,127,127,.82);background-clip:content-box}',
      '.dsh-idea-scroll.dsh-idea-scroll::-webkit-scrollbar-thumb:active{background:rgba(127,127,127,.95);background-clip:content-box}',
      '.dsh-idea-scroll.dsh-idea-scroll::-webkit-scrollbar-corner{background:transparent}',
      '.dsh-idea-scroll.dsh-idea-scroll::-webkit-scrollbar-button{display:none;width:0;height:0}',
      '@supports not selector(::-webkit-scrollbar){.dsh-idea-scroll{scrollbar-width:thin;scrollbar-color:rgba(127,127,127,.62) rgba(127,127,127,.16)}}',
      '.dsh-idea-code-row{transition:background-color .08s linear}',
      '.dsh-idea-code-row:hover{background:rgba(127,127,127,.10)}',
    ].join('\n')

    /** One tone per semantic state; the text token plus a tinted pill fill. */
    const TONES = {
      success: { fg: 'var(--dsw-alias-state-success-primary, #3fb950)', bg: 'rgba(63, 185, 80, 0.14)', border: 'rgba(63, 185, 80, 0.32)' },
      warn: { fg: 'var(--dsw-alias-state-warn-primary, #d29922)', bg: 'rgba(210, 153, 34, 0.14)', border: 'rgba(210, 153, 34, 0.32)' },
      error: { fg: 'var(--dsw-alias-state-error-primary, #f85149)', bg: 'rgba(248, 81, 73, 0.14)', border: 'rgba(248, 81, 73, 0.32)' },
      brand: { fg: 'var(--dsw-alias-state-business-primary, #58a6ff)', bg: 'rgba(88, 166, 255, 0.14)', border: 'rgba(88, 166, 255, 0.32)' },
      muted: { fg: LABEL_3, bg: LAYER_2, border: BORDER },
    }

    /** Porcelain-v2 letter → tone. */
    function changeTone(change) {
      switch (String(change || '').trim().charAt(0)) {
        case 'A': return 'success'
        case 'M':
        case 'T': return 'warn'
        case 'D':
        case 'U': return 'error'
        case 'R':
        case 'C': return 'brand'
        default: return 'muted'
      }
    }

    /** Declaration kind → tone, so classes, interfaces and records read apart. */
    function kindTone(kind) {
      switch (kind) {
        case 'class': return 'brand'
        case 'interface':
        case 'annotation': return 'success'
        case 'enum': return 'warn'
        case 'record': return 'error'
        default: return 'muted'
      }
    }

    /** First letter of a kind, for the 18px badge. */
    function kindLetter(kind) {
      if (kind === 'annotation') return '@'
      return String(kind || '?').charAt(0).toUpperCase()
    }

    /** `dir/` and `name` split, so the filename can carry the weight. */
    function splitPath(path) {
      const text = String(path || '')
      const cut = text.lastIndexOf('/')
      return cut < 0 ? { dir: '', name: text } : { dir: text.slice(0, cut + 1), name: text.slice(cut + 1) }
    }

    /**
     * Nest changed paths into the directory tree the Git view folds open, the
     * way IDEA groups a change list. Each node keeps its files and its children
     * so one pass can render and count them.
     *
     * @param {Array<{path: string}>} items
     * @returns {{ dirs: Map<string, any>, files: Array<any> }}
     */
    function buildChangeTree(items) {
      const root = { dirs: new Map(), files: [] }
      for (const item of items) {
        const parts = String(item.path || '').split('/')
        let node = root
        for (const part of parts.slice(0, -1)) {
          let child = node.dirs.get(part)
          if (child === undefined) {
            child = { dirs: new Map(), files: [] }
            node.dirs.set(part, child)
          }
          node = child
        }
        node.files.push(item)
      }
      return root
    }

    /**
     * File-type tiles for the change list, the way VS Code and GitHub Desktop
     * show them: the language mark on its brand colour, one glyph per family.
     * `dark` means the tile colour is light enough to need dark text.
     */
    const FILE_TYPES = {
      java: { label: 'J', color: '#d97742', name: 'Java' },
      kt: { label: 'K', color: '#a97bff', name: 'Kotlin' },
      kts: { label: 'K', color: '#a97bff', name: 'Kotlin script' },
      groovy: { label: 'G', color: '#4298b8', name: 'Groovy' },
      scala: { label: 'S', color: '#c22d40', name: 'Scala' },
      xml: { label: 'X', color: '#f0883e', name: 'XML' },
      json: { label: '{ }', color: '#cbcb41', dark: true, name: 'JSON' },
      yml: { label: 'Y', color: '#cb171e', name: 'YAML' },
      yaml: { label: 'Y', color: '#cb171e', name: 'YAML' },
      properties: { label: 'P', color: '#7cb342', name: 'Properties' },
      toml: { label: 'T', color: '#9c4221', name: 'TOML' },
      md: { label: 'M', color: '#519aba', name: 'Markdown' },
      markdown: { label: 'M', color: '#519aba', name: 'Markdown' },
      html: { label: '<>', color: '#e34c26', name: 'HTML' },
      htm: { label: '<>', color: '#e34c26', name: 'HTML' },
      css: { label: '#', color: '#7c5db0', name: 'CSS' },
      scss: { label: 'S', color: '#c6538c', name: 'SCSS' },
      js: { label: 'JS', color: '#e8d44d', dark: true, name: 'JavaScript' },
      mjs: { label: 'JS', color: '#e8d44d', dark: true, name: 'JavaScript' },
      cjs: { label: 'JS', color: '#e8d44d', dark: true, name: 'JavaScript' },
      jsx: { label: 'JS', color: '#61dafb', dark: true, name: 'React' },
      ts: { label: 'TS', color: '#3178c6', name: 'TypeScript' },
      tsx: { label: 'TS', color: '#3178c6', name: 'TypeScript' },
      py: { label: 'PY', color: '#3572a5', name: 'Python' },
      cs: { label: 'C#', color: '#178600', name: 'C#' },
      c: { label: 'C', color: '#6b7f95', name: 'C' },
      h: { label: 'H', color: '#6b7f95', name: 'C header' },
      cpp: { label: 'C+', color: '#f34b7d', name: 'C++' },
      hpp: { label: 'C+', color: '#f34b7d', name: 'C++ header' },
      go: { label: 'GO', color: '#00add8', dark: true, name: 'Go' },
      rs: { label: 'RS', color: '#dea584', dark: true, name: 'Rust' },
      rb: { label: 'RB', color: '#701516', name: 'Ruby' },
      php: { label: 'P', color: '#4f5d95', name: 'PHP' },
      sql: { label: 'SQL', color: '#e38c00', dark: true, name: 'SQL' },
      sh: { label: '$', color: '#89e051', dark: true, name: 'Shell' },
      bash: { label: '$', color: '#89e051', dark: true, name: 'Shell' },
      zsh: { label: '$', color: '#89e051', dark: true, name: 'Shell' },
      ps1: { label: 'PS', color: '#89e051', dark: true, name: 'PowerShell' },
      bat: { label: 'B', color: '#89e051', dark: true, name: 'Batch' },
      gradle: { label: 'GR', color: '#5c9e6b', name: 'Gradle' },
      dockerfile: { label: 'D', color: '#2496ed', name: 'Dockerfile' },
      png: { label: 'IMG', color: '#a074c4', name: 'Image' },
      jpg: { label: 'IMG', color: '#a074c4', name: 'Image' },
      jpeg: { label: 'IMG', color: '#a074c4', name: 'Image' },
      gif: { label: 'IMG', color: '#a074c4', name: 'Image' },
      webp: { label: 'IMG', color: '#a074c4', name: 'Image' },
      svg: { label: 'SVG', color: '#ffb13b', dark: true, name: 'SVG' },
      ico: { label: 'ICO', color: '#a074c4', name: 'Icon' },
      pdf: { label: 'PDF', color: '#d9534f', name: 'PDF' },
      lock: { label: 'L', color: '#9aa4b2', name: 'Lock file' },
      txt: { label: 'TXT', color: '#9aa4b2', name: 'Text' },
      log: { label: 'LOG', color: '#9aa4b2', name: 'Log' },
      gitignore: { label: 'GIT', color: '#6e7681', name: 'Git ignore' },
      gitattributes: { label: 'GIT', color: '#6e7681', name: 'Git attributes' },
      editorconfig: { label: 'EC', color: '#6e7681', name: 'Editor config' },
      env: { label: 'ENV', color: '#6e7681', name: 'Environment' },
      jar: { label: 'JAR', color: '#c9a227', dark: true, name: 'Jar' },
      class: { label: 'CL', color: '#c9a227', dark: true, name: 'Class' },
    }

    /** Which tile a path gets: extension first, then bare-dotfile names. */
    function fileTypeOf(name) {
      const text = String(name || '')
      const lower = text.toLowerCase()
      const cut = lower.lastIndexOf('.')
      const ext = cut > 0 ? lower.slice(cut + 1) : lower.startsWith('.') ? lower.slice(1) : ''
      const known = FILE_TYPES[ext]
      if (known !== undefined) return known
      if (ext !== '' && /^[a-z0-9]{1,4}$/.test(ext)) {
        return { label: ext.slice(0, 2).toUpperCase(), color: '#6e7681', name: ext.toUpperCase() }
      }
      return { label: '·', color: '#6e7681', name: 'File' }
    }

    /** The little coloured file-type tile in front of a file name. */
    function fileTypeTile(name) {
      const type = fileTypeOf(name)
      return h('span', {
        style: {
          ...styles.typeTile,
          background: type.color,
          color: type.dark === true ? '#0b0d12' : '#ffffff',
        },
        title: type.name ?? '',
      }, type.label)
    }

    /** The package and enclosing types of a declaration, without its own name. */
    function containerOf(entry) {
      const fqcn = String(entry.fqcn || '')
      const name = String(entry.name || '')
      if (fqcn.length > name.length) return fqcn.slice(0, fqcn.length - name.length - 1)
      return entry.package || ''
    }

    /**
     * IDEA-style secondary filter: the needle's characters must appear in order
     * (case-insensitively), wherever they sit in the text. Word starts and runs of
     * adjacent characters score higher, so "bdb" finds `BaseDeWuBusiness` before a
     * random match deep inside a package name.
     * @param {string} text
     * @param {string} needle
     * @returns {number | null} score, or null when the text does not match.
     */
    function fuzzyScore(text, needle) {
      const value = String(text ?? '').toLowerCase()
      const wanted = String(needle ?? '').trim().toLowerCase()
      if (wanted === '') return 0
      let at = 0
      let previous = -2
      let score = 0
      for (const character of wanted) {
        const found = value.indexOf(character, at)
        if (found === -1) return null
        if (found === previous + 1) score += 6
        if (found === 0 || /[^a-z0-9]/.test(value.charAt(found - 1))) score += 4
        score += Math.max(0, 4 - (found - at))
        at = found + 1
        previous = found
      }
      return score
    }

    /** One diff line → what it is, so each row can be coloured by its role. */
    function diffRows(text) {
      if (!text) return []
      return String(text).split('\n').map((line) => {
        let kind = 'ctx'
        if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('new file')
          || line.startsWith('deleted file') || line.startsWith('old mode') || line.startsWith('new mode')
          || line.startsWith('similarity ') || line.startsWith('rename ') || line.startsWith('\\')) kind = 'meta'
        else if (line.startsWith('@@')) kind = 'hunk'
        else if (line.startsWith('+++') || line.startsWith('---')) kind = 'meta'
        else if (line.startsWith('+')) kind = 'add'
        else if (line.startsWith('-')) kind = 'del'
        return { text: line, kind }
      })
    }

    /** `+n −m` for the diff header, ignoring the `+++`/`---` file markers. */
    function diffStats(rows) {
      let added = 0
      let removed = 0
      for (const row of rows) {
        if (row.kind === 'add') added += 1
        else if (row.kind === 'del') removed += 1
      }
      return { added, removed }
    }

    /** Per-line colour for the diff body. */
    function diffLineStyle(kind) {
      // Changed lines are amber and bold: green-on-green (and red-on-red) is hard
      // to read on the dark panel, and the +/− gutter already says which is which.
      if (kind === 'add') {
        return {
          background: 'var(--dsw-alias-file-diff-added-bg, rgba(63, 185, 80, 0.10))',
          color: 'var(--dsw-alias-state-warn-primary, #e3b341)',
          fontWeight: '600',
        }
      }
      if (kind === 'del') {
        return {
          background: 'var(--dsw-alias-file-diff-deleted-bg, rgba(248, 81, 73, 0.10))',
          color: 'var(--dsw-alias-state-warn-primary, #e3b341)',
          fontWeight: '600',
        }
      }
      if (kind === 'hunk') {
        return { background: LAYER_2, color: 'var(--dsw-alias-state-business-primary, #58a6ff)', fontWeight: '600' }
      }
      if (kind === 'meta') return { color: LABEL_3 }
      return { color: LABEL_2, fontWeight: '500' }
    }

    /** Inline 16px line icons, stroke-based so they inherit `currentColor`. */
    function Icon(props) {
      const size = props && props.size ? props.size : 14
      const shapes = {
        search: [{ d: 'M7 12.5a5.5 5.5 0 1 1 0-11 5.5 5.5 0 0 1 0 11Z' }, { d: 'M11.2 11.2 14.5 14.5' }],
        refresh: [{ d: 'M13.5 8a5.5 5.5 0 1 1-1.7-4' }, { d: 'M13.5 2.5V6H10' }],
        branch: [{ d: 'M4.5 4.5v7' }, { d: 'M4.5 7.5h4a2.5 2.5 0 0 1 2.5 2.5v1.5' }, { c: [4.5, 3.5, 1.3] }, { c: [11, 12.8, 1.3] }],
        folder: [{ d: 'M2.5 4.5h4l1.2 1.5h5.8v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1Z' }],
        check: [{ d: 'M3.5 8.5 6.5 11.5 12.5 4.5' }],
        file: [{ d: 'M4 2.5h5l3 3v8h-8Z' }, { d: 'M9 2.5v3h3' }],
        arrow: [{ d: 'M5 8h6' }, { d: 'M8.5 5.5 11 8l-2.5 2.5' }],
        close: [{ d: 'M4.5 4.5 11.5 11.5' }, { d: 'M11.5 4.5 4.5 11.5' }],
        alert: [{ d: 'M8 2.5 14 13.5H2Z' }, { d: 'M8 6.5v3' }, { c: [8, 11.6, 0.5] }],
        clock: [{ d: 'M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Z' }, { d: 'M8 5.5V8l2.2 1.4' }],
      }
      const list = shapes[props && props.name ? props.name : 'file'] || shapes.file
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: '1.4',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        style: { flex: '0 0 auto', display: 'block' },
      }, ...list.map((shape, at) => (shape.c
        ? h('circle', { key: at, cx: shape.c[0], cy: shape.c[1], r: shape.c[2] })
        : h('path', { key: at, d: shape.d }))))
    }

    const styles = {
      root: {
        display: 'flex',
        flexDirection: 'column',
        height: '100%',
        minHeight: '0',
        boxSizing: 'border-box',
        color: LABEL,
        fontSize: '13px',
        background: 'transparent',
      },
      header: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        padding: '8px 10px',
        borderBottom: `1px solid ${BORDER}`,
        flex: '0 0 auto',
      },
      segmented: {
        display: 'inline-flex',
        // Five tabs plus counts have to survive a narrow sidebar: wrap rather
        // than clip the last one, since Git is the tab people reach for last.
        flexWrap: 'wrap',
        gap: '2px',
        padding: '2px',
        borderRadius: '9px',
        background: LAYER_2,
      },
      segment: {
        padding: '4px 10px',
        borderRadius: '7px',
        border: 'none',
        background: 'transparent',
        color: LABEL_2,
        fontSize: '12px',
        fontWeight: '500',
        lineHeight: '18px',
        cursor: 'pointer',
      },
      segmentActive: {
        background: 'var(--dsw-alias-bg-base, rgba(255, 255, 255, 0.06))',
        color: LABEL,
        boxShadow: '0 1px 2px rgba(0, 0, 0, 0.28)',
      },
      count: {
        marginLeft: '4px',
        fontFamily: MONO,
        fontSize: '10.5px',
        color: LABEL_3,
      },
      iconButton: {
        width: '28px',
        height: '28px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '0',
        borderRadius: '7px',
        border: '1px solid transparent',
        background: 'transparent',
        color: LABEL_2,
        cursor: 'pointer',
      },
      inputRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '8px 10px 6px',
        flex: '0 0 auto',
      },
      inputShell: {
        flex: '1 1 auto',
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        minWidth: '0',
        height: '30px',
        padding: '0 8px',
        borderRadius: '8px',
        border: `1px solid ${BORDER}`,
        background: LAYER_1,
        color: LABEL_3,
      },
      input: {
        flex: '1 1 auto',
        minWidth: '0',
        padding: '0',
        border: 'none',
        outline: 'none',
        background: 'transparent',
        color: LABEL,
        fontSize: '12px',
        fontFamily: MONO,
      },
      progressTrack: {
        height: '2px',
        margin: '0 10px 6px',
        borderRadius: '999px',
        background: LAYER_2,
        overflow: 'hidden',
        flex: '0 0 auto',
      },
      progressFill: {
        height: '100%',
        borderRadius: '999px',
        background: 'var(--dsw-alias-brand-primary, #58a6ff)',
        transition: 'width 240ms ease',
      },
      scroll: { flex: '1 1 auto', minHeight: '0', overflowY: 'auto', overflowX: 'hidden' },
      repoCard: {
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        padding: '10px 12px',
        borderBottom: `1px solid ${BORDER}`,
        flex: '0 0 auto',
      },
      branchRow: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: '0' },
      branchName: { fontFamily: MONO, fontSize: '12.5px', fontWeight: '600', color: LABEL, whiteSpace: 'nowrap' },
      upstream: {
        fontFamily: MONO,
        fontSize: '11px',
        color: LABEL_3,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        minWidth: '0',
      },
      pill: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: '3px',
        padding: '1px 6px',
        borderRadius: '999px',
        border: '1px solid',
        fontFamily: MONO,
        fontSize: '10.5px',
        fontWeight: '600',
        lineHeight: '15px',
      },
      cleanRow: { display: 'flex', alignItems: 'center', gap: '6px', fontSize: '11.5px', color: LABEL_3 },
      section: { display: 'flex', alignItems: 'baseline', gap: '6px', padding: '10px 12px 4px' },
      sectionTitle: {
        fontSize: '10.5px',
        fontWeight: '600',
        letterSpacing: '0.07em',
        textTransform: 'uppercase',
        color: LABEL_3,
      },
      sectionCount: { fontFamily: MONO, fontSize: '10.5px', color: LABEL_3 },
      list: { display: 'flex', flexDirection: 'column', gap: '1px', padding: '0 6px 6px' },
      row: {
        display: 'flex',
        alignItems: 'center',
        gap: '8px',
        width: '100%',
        padding: '6px 8px',
        borderRadius: '8px',
        border: '1px solid transparent',
        background: 'transparent',
        color: 'inherit',
        textAlign: 'left',
        cursor: 'pointer',
        minWidth: '0',
      },
      rowActive: { background: ACTIVE, borderColor: BORDER },
      badge: {
        flex: '0 0 auto',
        width: '18px',
        height: '18px',
        borderRadius: '5px',
        border: '1px solid',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: MONO,
        fontSize: '10px',
        fontWeight: '700',
        lineHeight: '1',
      },
      fileText: { display: 'flex', flexDirection: 'column', gap: '1px', minWidth: '0', flex: '1 1 auto' },
      fileName: { fontSize: '12.5px', fontWeight: '500', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      fileDir: {
        fontFamily: MONO,
        fontSize: '10.5px',
        color: LABEL_3,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      stagedDot: { flex: '0 0 auto', width: '6px', height: '6px', borderRadius: '999px' },
      typeTile: {
        flex: '0 0 auto',
        width: '16px',
        height: '16px',
        borderRadius: '4px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        fontFamily: MONO,
        fontWeight: '700',
        fontSize: '7.5px',
        lineHeight: '1',
        letterSpacing: '-0.3px',
        userSelect: 'none',
      },
      changeLetter: {
        flex: '0 0 auto',
        width: '12px',
        textAlign: 'center',
        fontFamily: MONO,
        fontSize: '10px',
        fontWeight: '700',
      },
      centered: {
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '8px',
        padding: '28px 24px',
        textAlign: 'center',
        color: LABEL_3,
      },
      centeredTitle: { fontSize: '12.5px', fontWeight: '600', color: LABEL_2 },
      centeredText: { fontSize: '11.5px', lineHeight: '1.65', color: LABEL_3 },
      hint: { padding: '12px 14px', fontSize: '11.5px', lineHeight: '1.6', color: LABEL_3 },
      errorBar: {
        margin: '0 10px 6px',
        padding: '6px 8px',
        borderRadius: '8px',
        border: '1px solid rgba(248, 81, 73, 0.32)',
        background: 'rgba(248, 81, 73, 0.12)',
        color: 'var(--dsw-alias-state-error-primary, #f85149)',
        fontSize: '11.5px',
        lineHeight: '1.5',
        wordBreak: 'break-word',
        flex: '0 0 auto',
      },
      diffCard: {
        display: 'flex',
        flexDirection: 'column',
        borderTop: `1px solid ${BORDER}`,
        flex: '0 1 auto',
        minHeight: '0',
        maxHeight: '48%',
      },
      cardHeader: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '6px 12px',
        borderBottom: `1px solid ${BORDER}`,
        background: LAYER_1,
        flex: '0 0 auto',
      },
      cardTitle: {
        flex: '1 1 auto',
        minWidth: '0',
        fontFamily: MONO,
        fontSize: '11px',
        color: LABEL_2,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
      },
      diffBody: {
        flex: '1 1 auto',
        minHeight: '60px',
        overflow: 'auto',
        padding: '4px 0',
        fontFamily: '"JetBrains Mono", Consolas, "SimHei", "Microsoft YaHei", monospace',
        fontSize: '12px',
        fontWeight: '600',
        lineHeight: '1.6',
        color: LABEL_2,
      },
      diffLine: { display: 'flex', minWidth: 'max-content', whiteSpace: 'pre' },
      diffGutter: {
        flex: '0 0 auto',
        width: '26px',
        paddingRight: '8px',
        textAlign: 'right',
        color: 'var(--dsw-alias-label-tertiary, rgba(160, 160, 160, 0.7))',
        userSelect: 'none',
      },
      previewLine: { display: 'flex', minWidth: 'max-content', whiteSpace: 'pre' },
      previewNumber: {
        flex: '0 0 auto',
        width: '40px',
        paddingRight: '10px',
        textAlign: 'right',
        color: LABEL_3,
        userSelect: 'none',
        fontVariantNumeric: 'tabular-nums',
        opacity: '0.9',
      },
      previewText: {
        paddingRight: '12px',
        // Primary label, not the secondary one: the preview is source code, and
        // 11.5px of washed-out grey is the fastest way to make it unreadable.
        color: LABEL,
        fontWeight: '600',
      },
      codeScroll: {
        flex: '1 1 auto',
        minHeight: '0',
        maxHeight: '100%',
        overflowX: 'auto',
        overflowY: 'auto',
        padding: '8px 0 10px',
        fontFamily: CODE_FONT,
        fontSize: '12.5px',
        // The whole file is text people read for a living, so: the theme's primary
        // label colour (near-black on a light theme, full brightness on a dark one
        // — a hard-coded black would vanish in dark mode), a solid 600 to stop 12px
        // Java glyphs from looking washed out, and a roomier line for scanning.
        fontWeight: '600',
        lineHeight: `${String(CODE_LINE_HEIGHT)}px`,
        fontVariantLigatures: 'none',
      },
      codeRow: {
        display: 'flex',
        minWidth: 'max-content',
        whiteSpace: 'pre',
        borderLeft: '2px solid transparent',
      },
      codeHit: {
        background: 'rgba(59, 130, 246, 0.14)',
        borderLeft: '2px solid var(--dsw-alias-state-business-primary, #3b82f6)',
      },
      codeNumber: {
        flex: '0 0 auto',
        width: '46px',
        paddingRight: '12px',
        marginRight: '10px',
        textAlign: 'right',
        color: LABEL_3,
        borderRight: `1px solid ${BORDER}`,
        fontVariantNumeric: 'tabular-nums',
        fontWeight: '500',
        userSelect: 'none',
        opacity: '0.9',
      },
      codeText: { paddingRight: '16px', color: LABEL },
      codeMarkerIdle: { flex: '0 0 auto', width: '2px' },
      codeMarker: { flex: '0 0 auto', width: '2px', background: 'var(--dsw-alias-state-warn-primary, #f5a524)' },
      codeMatchRow: { background: 'rgba(245, 165, 36, 0.08)' },
      codeNumberMarked: {
        color: 'var(--dsw-alias-state-warn-primary, #f5a524)',
        fontWeight: '600',
        opacity: '1',
      },
      findBar: {
        flex: '0 0 auto',
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        padding: '5px 6px',
        borderBottom: `1px solid ${BORDER}`,
        background: LAYER_1,
      },
      findInput: {
        flex: '1 1 auto',
        minWidth: '0',
        padding: '3px 7px',
        fontFamily: MONO,
        fontSize: '11.5px',
        color: 'var(--dsw-alias-label-primary, #e6edf3)',
        background: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.04))',
        border: `1px solid ${BORDER}`,
        borderRadius: '5px',
        outline: 'none',
      },
      findCount: {
        flex: '0 0 auto',
        minWidth: '36px',
        textAlign: 'right',
        fontFamily: MONO,
        fontSize: '10.5px',
        color: LABEL_3,
      },
      findCountMiss: { color: 'var(--dsw-alias-state-error-primary, #f85149)' },
      findButton: {
        flex: '0 0 auto',
        width: '20px',
        height: '20px',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '0',
        fontSize: '11px',
        lineHeight: '1',
        color: LABEL_2,
        background: 'transparent',
        border: `1px solid ${BORDER}`,
        borderRadius: '4px',
        cursor: 'pointer',
      },
      findMark: {
        padding: '0 1px',
        borderRadius: '2px',
        color: 'inherit',
        background: 'rgba(245, 165, 36, 0.28)',
      },
      findMarkActive: {
        padding: '0 1px',
        borderRadius: '2px',
        color: 'var(--dsw-alias-label-primary, #0b0d12)',
        background: 'var(--dsw-alias-state-warn-primary, #f5a524)',
      },
      iconButtonOn: { background: ACTIVE, color: 'var(--dsw-alias-label-primary, #e6edf3)' },
      // ----- split view: result list + IDEA-style preview pane -----------
      splitRow: { display: 'flex', flex: '1 1 auto', minHeight: '0', gap: '0' },
      resultsCol: { display: 'flex', flexDirection: 'column', flex: '1 1 58%', minWidth: '0' },
      previewCol: {
        display: 'flex', flexDirection: 'column', flex: '1 1 42%', minWidth: '0',
        borderLeft: `1px solid ${BORDER}`, background: 'var(--dsw-alias-bg-layer-1, transparent)',
      },
      previewPane: { display: 'flex', flexDirection: 'column', flex: '1 1 auto', minHeight: '0' },
      previewHeader: {
        display: 'flex', alignItems: 'center', gap: '6px', flex: '0 0 auto',
        padding: '6px 8px 4px', borderBottom: `1px solid ${BORDER}`,
      },
      previewFile: {
        fontFamily: MONO, fontSize: '11px', color: 'var(--dsw-alias-label-secondary, #9aa4b2)',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
      },
      previewBody: {
        flex: '1 1 auto', minHeight: '0', overflow: 'auto', padding: '4px 0 8px',
        fontFamily: CODE_FONT, fontSize: '12px', lineHeight: '20px',
      },
      previewLine: { display: 'flex', alignItems: 'baseline', gap: '8px', padding: '0 8px', whiteSpace: 'pre' },
      previewLineHit: {
        background: 'rgba(56, 139, 253, 0.16)',
        boxShadow: 'inset 2px 0 0 var(--dsw-alias-state-business-primary, #388bfd)',
      },
      previewNumber: {
        flex: '0 0 34px', textAlign: 'right', color: LABEL_3,
        fontVariantNumeric: 'tabular-nums', userSelect: 'none',
      },
      previewText: { flex: '1 1 auto', color: 'var(--dsw-alias-label-primary, #e6edf3)', overflow: 'hidden', textOverflow: 'ellipsis' },
      previewEmpty: {
        display: 'flex', flex: '1 1 auto', alignItems: 'center', justifyContent: 'center',
        padding: '16px', textAlign: 'center', color: LABEL_3, fontSize: '11.5px',
      },
      // ----- kind filters + pagination -----------------------------------
      kindBar: { display: 'flex', alignItems: 'center', gap: '4px', flex: '0 0 auto', padding: '0 10px 6px' },
      kindChip: {
        fontSize: '11px', padding: '1px 7px', borderRadius: '999px', cursor: 'pointer',
        color: LABEL_2, background: 'transparent', border: `1px solid ${BORDER}`,
      },
      kindChipActive: {
        color: 'var(--dsw-alias-label-primary, #e6edf3)',
        background: 'var(--dsw-alias-state-business-primary, #388bfd)',
        borderColor: 'transparent',
      },
      /**
       * One hit from "find in path": the source line, clipped, in the code font.
       * It must not push the row taller when a file has very long lines.
       */
      textMatch: {
        fontFamily: MONO,
        fontSize: '11.5px',
        lineHeight: '16px',
        color: LABEL_2,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        flex: '1 1 auto',
        minWidth: '0',
      },
      /**
       * The coverage strip above the text results: how much of the workspace was
       * read, and the button that reads the rest. It stays visible while rows are
       * shown, because "these are all the hits" is exactly the wrong impression to
       * leave when only part of the tree was scanned.
       */
      textCoverage: {
        display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap',
        padding: '4px 10px 6px', fontSize: '11px', color: LABEL_2,
        borderBottom: `1px solid ${BORDER}`,
      },
      pager: {
        display: 'flex', alignItems: 'center', gap: '6px', flex: '0 0 auto',
        padding: '4px 10px 6px', borderTop: `1px solid ${BORDER}`,
      },
      pagerButton: {
        minWidth: '20px', height: '20px', padding: '0 6px', borderRadius: '4px', cursor: 'pointer',
        color: LABEL_2, background: 'transparent', border: `1px solid ${BORDER}`, fontSize: '13px', lineHeight: '1',
      },
      pagerText: { fontSize: '11px', color: LABEL_2, whiteSpace: 'nowrap' },
      pageSelect: {
        height: '20px', fontSize: '11px', borderRadius: '4px', padding: '0 2px',
        color: LABEL_2, background: 'transparent', border: `1px solid ${BORDER}`,
      },
      rowOpen: {
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        width: '18px', height: '18px', flex: '0 0 auto', borderRadius: '4px', cursor: 'pointer',
        color: LABEL_3, opacity: '0.85',
      },
      // ----- change tree: directories and modules -------------------------
      dirRow: {
        display: 'flex', alignItems: 'center', gap: '5px', width: '100%', minHeight: '22px',
        padding: '0 8px', background: 'transparent', border: 'none', cursor: 'pointer',
        color: 'var(--dsw-alias-label-primary, #e6edf3)', fontSize: '11.5px', textAlign: 'left',
      },
      moduleRow: {
        display: 'flex', alignItems: 'center', gap: '5px', width: '100%', minHeight: '24px',
        margin: '2px 0', padding: '0 8px', cursor: 'pointer', textAlign: 'left',
        background: LAYER_2, border: `1px solid ${BORDER}`, borderRadius: '5px',
        color: 'var(--dsw-alias-label-primary, #e6edf3)', fontSize: '11.5px', fontWeight: '600',
      },
      chevron: { flex: '0 0 10px', color: LABEL_3, fontSize: '9px', lineHeight: '1' },
      envCard: {
        flex: '0 0 auto', margin: '0 10px 6px', padding: '6px 8px', borderRadius: '6px',
        background: LAYER_2, border: `1px solid ${BORDER}`, display: 'flex', flexDirection: 'column', gap: '4px',
      },
      envHead: { display: 'flex', alignItems: 'center', justifyContent: 'space-between' },
      envTitle: { fontSize: '11px', fontWeight: '600', color: LABEL_2, letterSpacing: '0.2px' },
      envClose: {
        border: 'none', background: 'transparent', color: LABEL_3, cursor: 'pointer',
        fontSize: '11px', lineHeight: '1', padding: '2px 4px', borderRadius: '3px',
      },
      envRow: { display: 'flex', alignItems: 'flex-start', gap: '6px' },
      envDot: { flex: '0 0 auto', width: '6px', height: '6px', borderRadius: '50%', marginTop: '5px' },
      envText: { flex: '1 1 auto', fontSize: '11px', lineHeight: '1.5', color: LABEL_2, wordBreak: 'break-word' },
      envFix: { fontFamily: MONO, fontSize: '10.5px', color: LABEL_3 },
      dirName: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      moduleName: { flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      toolRow: {
        display: 'flex', alignItems: 'center', gap: '4px', flex: '0 0 auto', padding: '0 10px 6px',
      },
      toolButton: {
        height: '20px', padding: '0 7px', borderRadius: '4px', cursor: 'pointer', fontSize: '11px',
        color: LABEL_2, background: 'transparent', border: `1px solid ${BORDER}`, whiteSpace: 'nowrap',
      },
      classChip: {
        flex: '0 0 auto',
        fontFamily: MONO,
        fontSize: '11.5px',
        fontWeight: '600',
        color: 'var(--dsw-alias-label-primary, #e6edf3)',
        background: 'var(--dsw-alias-bg-layer-2, rgba(255,255,255,0.04))',
        border: `1px solid ${BORDER}`,
        borderRadius: '5px',
        padding: '1px 6px',
        cursor: 'context-menu',
        userSelect: 'none',
      },
      menu: {
        position: 'fixed',
        zIndex: '60',
        minWidth: '180px',
        padding: '4px',
        borderRadius: '8px',
        border: `1px solid ${BORDER}`,
        background: 'var(--dsw-alias-bg-layer-1, #161b22)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
      },
      menuItem: {
        display: 'block',
        width: '100%',
        textAlign: 'left',
        border: 'none',
        background: 'transparent',
        color: LABEL,
        fontSize: '12px',
        padding: '6px 10px',
        borderRadius: '5px',
        cursor: 'pointer',
      },
      pickerWrap: {
        position: 'fixed',
        inset: '0',
        zIndex: '65',
        display: 'flex',
        alignItems: 'flex-start',
        justifyContent: 'center',
        paddingTop: '11vh',
        background: 'rgba(0, 0, 0, 0.38)',
      },
      picker: {
        display: 'flex',
        flexDirection: 'column',
        width: 'min(430px, 92vw)',
        maxHeight: '62vh',
        borderRadius: '10px',
        border: `1px solid ${BORDER}`,
        overflow: 'hidden',
        background: 'var(--dsw-alias-bg-layer-1, #161b22)',
        boxShadow: '0 18px 44px rgba(0, 0, 0, 0.45)',
      },
      pickerHead: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        padding: '8px 10px 6px',
      },
      pickerTitle: { fontSize: '11.5px', fontWeight: '600', color: LABEL_2, letterSpacing: '0.2px' },
      pickerInput: {
        margin: '0 10px 6px',
        height: '26px',
        padding: '0 8px',
        borderRadius: '6px',
        border: `1px solid ${BORDER}`,
        background: LAYER_2,
        color: LABEL,
        fontSize: '12px',
        fontFamily: MONO,
        outline: 'none',
      },
      pickerList: {
        display: 'flex',
        flexDirection: 'column',
        gap: '1px',
        padding: '4px 6px 8px',
        overflowY: 'auto',
      },
      pickerRow: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        width: '100%',
        padding: '5px 8px',
        border: 'none',
        borderRadius: '5px',
        background: 'transparent',
        color: LABEL,
        fontSize: '12px',
        textAlign: 'left',
        cursor: 'pointer',
      },
      pickerRowActive: { background: ACTIVE },
      pickerMeta: {
        flex: '0 0 auto',
        maxWidth: '46%',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        color: LABEL_3,
        fontFamily: MONO,
        fontSize: '10.5px',
      },
      pickerEmpty: { padding: '16px 10px', textAlign: 'center', color: LABEL_3, fontSize: '11.5px' },
      pickerHint: {
        padding: '5px 10px 7px',
        borderTop: `1px solid ${BORDER}`,
        color: LABEL_3,
        fontSize: '10.5px',
      },
      fileAskRow: {
        display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: '6px',
        padding: '2px 10px 10px',
      },
      toast: {
        position: 'fixed',
        bottom: '18px',
        left: '50%',
        transform: 'translateX(-50%)',
        zIndex: '70',
        padding: '5px 12px',
        borderRadius: '999px',
        fontSize: '11.5px',
        color: LABEL,
        background: 'var(--dsw-alias-bg-layer-1, #161b22)',
        border: `1px solid ${BORDER}`,
        boxShadow: '0 6px 16px rgba(0, 0, 0, 0.35)',
      },
      fileHeader: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '6px 10px',
        borderBottom: `1px solid ${BORDER}`,
        flex: '0 0 auto',
      },
      footer: {
        display: 'flex',
        alignItems: 'center',
        gap: '6px',
        padding: '6px 12px',
        borderTop: `1px solid ${BORDER}`,
        fontSize: '11px',
        color: LABEL_3,
        flex: '0 0 auto',
      },
      dot: { flex: '0 0 auto', width: '6px', height: '6px', borderRadius: '999px' },
    }

    /**
     * One label per porcelain v2 change letter, in the IDEA vocabulary.
     * @param {string} change - the letter git printed, e.g. `M`.
     * @param {(key: string) => string} translate - bound locale lookup.
     */
    function describe(change, translate) {
      const letter = String(change || '').trim().charAt(0)
      const key = `change_${letter}`
      const label = translate(key)
      return label === key ? change : label
    }

    /** Tone-colored pill shared by the git cards, the file header and results. */
    function tonePill(tone, text, title) {
      const colors = TONES[tone] ?? TONES.muted
      return h('span', {
        style: { ...styles.pill, color: colors.fg, background: colors.bg, borderColor: colors.border },
        title,
      }, text)
    }

    /** `file:line` of a declaration row. */
    function locationOf(entry) {
      return `${entry.file}:${entry.line}`
    }

    /** Fill the `{name}` slots of a locale template. */
    function fill(text, values) {
      let out = String(text)
      for (const [key, value] of Object.entries(values)) out = out.split(`{${key}}`).join(String(value))
      return out
    }

    /**
     * IDEA's preview pane: the source of the highlighted hit, cropped around its
     * declaration, so the result list does not have to leave the sidebar.
     */
    function PreviewPane(props) {
      const t = props.t
      const preview = props.preview
      if (preview === null || preview.data === undefined) {
        return h('div', { style: styles.previewEmpty }, props.busy === true ? t('loadingPreview') : t('previewHint'))
      }
      const data = preview.data
      const entry = preview.entry
      const parts = splitPath(entry.file)
      const declared = data.line ?? entry.line
      return h(React.Fragment, null,
        h('div', { style: styles.previewHeader },
          fileTypeTile(parts.name),
          h('span', { style: styles.previewFile, title: locationOf(entry) }, `${parts.name}:${declared}`),
          h('span', { style: { flex: '1 1 auto' } }),
          h('button', {
            type: 'button',
            style: styles.iconButton,
            title: t('openInTab'),
            'aria-label': t('openInTab'),
            onClick: () => { props.onOpen(entry) },
          }, h(Icon, { name: 'arrow', size: 11 })),
        ),
        h('div', { style: styles.previewBody, className: SCROLL_CLASS },
          ...(data.lines ?? []).map((line) => h('div', {
            key: line.number,
            style: { ...styles.previewLine, ...(line.number === declared ? styles.previewLineHit : null) },
          },
            h('span', { style: styles.previewNumber }, String(line.number)),
            h('span', { style: styles.previewText }, line.text === '' ? ' ' : line.text),
          )),
        ),
      )
    }

    /** The panel body registered for the `idea-search` tab kind. */
    function IdeaPanel(props) {
      const t = props && typeof props.t === 'function' ? props.t : (key) => key
      const sessionId = props && props.sessionId
      const [view, setView] = React.useState(() => panelMemory.view)
      const [root, setRoot] = React.useState('')
      const [connected, setConnected] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [nonce, setNonce] = React.useState(0)
      const { menu, open, close } = useContextMenu()
      const { toast, show } = useToast()
      /** Result of `/env/check`: what this install is missing, if anything. */
      const [env, setEnv] = React.useState(null)
      const [envHidden, setEnvHidden] = React.useState(false)

      /** Copy one hit's name or path from the result list's right-click menu. */
      function copyEntry(text, label) {
        if (typeof text !== 'string' || text === '') return
        void copyText(text).then((copied) => { show(copied ? `${label} ✓` : `${label} ✗`) })
      }

      // Class search state.
      const [query, setQuery] = React.useState(() => panelMemory.query)
      const [searching, setSearching] = React.useState(false)
      const [index, setIndex] = React.useState(null)
      const [results, setResults] = React.useState([])
      const [active, setActive] = React.useState(0)
      /** '', 'class', 'interface', 'enum' or 'annotation'. */
      const [kindFilter, setKindFilter] = React.useState(() => panelMemory.kindFilter)
      /** Zero-based page and page size for the result list. */
      const [page, setPage] = React.useState(() => panelMemory.page)
      const [pageSize, setPageSize] = React.useState(() => panelMemory.pageSize)
      /** Matching declarations across all pages, not just this one. */
      const [total, setTotal] = React.useState(0)
      /** Matches that the current kind filter hides, used for the "widen" hint. */
      const [otherKinds, setOtherKinds] = React.useState(0)
      /** Right-hand preview of the highlighted row. */
      const [preview, setPreview] = React.useState(null)
      const [previewBusy, setPreviewBusy] = React.useState(false)

      // "Go to File" state: the same paging shape as the class search.
      const [fileQuery, setFileQuery] = React.useState(() => panelMemory.fileQuery)
      const [filePage, setFilePage] = React.useState(() => panelMemory.filePage)
      const [filePageSize, setFilePageSize] = React.useState(() => panelMemory.filePageSize)
      const [fileTotal, setFileTotal] = React.useState(0)
      const [fileResults, setFileResults] = React.useState([])
      const [fileActive, setFileActive] = React.useState(0)
      const [filePreview, setFilePreview] = React.useState(null)
      const [filePreviewBusy, setFilePreviewBusy] = React.useState(false)
      const [fileTruncated, setFileTruncated] = React.useState(false)
      /** How the Files view groups: flat, by directory, or by module. */
      const [fileMode, setFileMode] = React.useState(() => panelMemory.fileMode)
      /**
       * Folders the user opened, by `module|dir` state key. Empty is the normal
       * state: a tree opens folded, like a project view that has never been
       * touched, so a 5 000-path reply costs nothing until someone asks for it.
       */
      const [fileExpanded, setFileExpanded] = React.useState(() => new Set(panelMemory.fileExpanded))
      /** Set while "Expand all" waits for a yes: `{ files, dirs }`. */
      const [fileAsk, setFileAsk] = React.useState(null)
      // Two workspaces can share a relative path (`src/main/java/demo`), so the
      // folds belong to one root: when the host reports a different one, they are
      // dropped rather than hiding a directory in the workspace now on screen.
      const fileRootRef = React.useRef('')
      /** Maven/Gradle roots, so the tree groups the way IDEA's project view does. */
      const [fileModules, setFileModules] = React.useState([])
      /** True when a broad query matched more paths than the tree may carry. */
      const [filePathsTruncated, setFilePathsTruncated] = React.useState(false)

      // "Recent files" state. The host owns the order; this view only filters it.
      const [recent, setRecent] = React.useState([])
      const [recentQuery, setRecentQuery] = React.useState(() => panelMemory.recentQuery)
      const [recentActive, setRecentActive] = React.useState(0)
      const [recentPreview, setRecentPreview] = React.useState(null)
      const [recentPreviewBusy, setRecentPreviewBusy] = React.useState(false)
      const [recentBusy, setRecentBusy] = React.useState(false)

      // "Search everywhere" state: one merged list of classes, files and recents.
      const [everywhere, setEverywhere] = React.useState(null)
      const [everywhereQuery, setEverywhereQuery] = React.useState(() => panelMemory.everywhereQuery)
      const [everywhereActive, setEverywhereActive] = React.useState(0)
      const [everywhereBusy, setEverywhereBusy] = React.useState(false)
      const [everywherePreview, setEverywherePreview] = React.useState(null)
      const [everywherePreviewBusy, setEverywherePreviewBusy] = React.useState(false)

      // "Find in path" state: matches inside file contents, grouped by file.
      const [textQuery, setTextQuery] = React.useState(() => panelMemory.textQuery)
      const [textCase, setTextCase] = React.useState(() => panelMemory.textCase)
      const [textRegex, setTextRegex] = React.useState(() => panelMemory.textRegex)
      const [textReply, setTextReply] = React.useState(null)
      const [textActive, setTextActive] = React.useState(0)
      const [textPreview, setTextPreview] = React.useState(null)
      const [textPreviewBusy, setTextPreviewBusy] = React.useState(false)
      const [textBusy, setTextBusy] = React.useState(false)
      /** A "scan the rest" request is in flight; the button shows it. */
      const [textMore, setTextMore] = React.useState(false)
      /** Bumped to scan the same query again from the start (listing moved). */
      const [textRestart, setTextRestart] = React.useState(0)
      /**
       * Which search the page on screen belongs to, and which search is current.
       *
       * `textReply` outlives the query that produced it (a new query does not
       * clear the rows while the debounce runs), so a continuation must prove it
       * still belongs to what is on screen before it appends anything: a reply
       * merged into another query's list would show rows the panel never asked
       * for, and could scan the new query from the old cursor.
       */
      const textRun = React.useRef({ generation: 0, replyGeneration: -1, more: false })

      // Git state.
      const [repo, setRepo] = React.useState(null)
      const [selected, setSelected] = React.useState('')
      /** Extra line for the diff card when there is nothing to diff (untracked). */
      const [diffNote, setDiffNote] = React.useState('')
      /** `list` keeps every change flat; `dir` / `module` build the IDEA tree. */
      const [gitMode, setGitMode] = React.useState('list')
      const [collapsed, setCollapsed] = React.useState(new Set())
      const [modules, setModules] = React.useState([])
      const [diff, setDiff] = React.useState('')
      const [diffBusy, setDiffBusy] = React.useState(false)

      /**
       * "Show implementations" picker: right-clicking a type asks which of its
       * implementations to jump to instead of opening a hierarchy tab straight
       * away. `null` means closed; otherwise the subject plus its candidates.
       * @type {null | { subject: object, items: object[], query: string, active: number }}
       */
      const [picker, setPicker] = React.useState(null)
      const pickerRef = React.useRef(null)
      const pickerOpen = picker !== null

      const ask = React.useMemo(() => ({ root, sessionId }), [root, sessionId])
      const inputRef = React.useRef(null)

      // Mirror the inputs the user typed into panel memory, so coming back to
      // this tab restores the search instead of starting over.
      React.useEffect(() => {
        panelMemory.view = view
        panelMemory.query = query
        panelMemory.kindFilter = kindFilter
        panelMemory.page = page
        panelMemory.pageSize = pageSize
        panelMemory.fileQuery = fileQuery
        panelMemory.filePage = filePage
        panelMemory.filePageSize = filePageSize
        panelMemory.fileMode = fileMode
        panelMemory.fileExpanded = [...fileExpanded]
        panelMemory.recentQuery = recentQuery
        panelMemory.everywhereQuery = everywhereQuery
        panelMemory.textQuery = textQuery
        panelMemory.textCase = textCase
        panelMemory.textRegex = textRegex
      }, [view, query, kindFilter, page, pageSize, fileQuery, filePage, filePageSize, fileMode, fileExpanded, recentQuery, everywhereQuery, textQuery, textCase, textRegex])

      // Focus the picker's filter once it opens (not on every keystroke).
      React.useEffect(() => {
        if (!pickerOpen) return undefined
        const timer = setTimeout(() => { pickerRef.current?.focus?.() }, 0)
        return () => { clearTimeout(timer) }
      }, [pickerOpen])

      // A Ctrl+Shift+N request opens the search view and focuses the box once painted.
      /**
       * Subscribe this panel to a "show me view X" channel.
       *
       * A request can land before the panel exists: the shortcut opens a closed
       * tab, and `openTab` mounts the panel *after* the fan-out ran, so it marks
       * the channel `pending`. Subscribing picks that up once; a request made
       * while a panel is mounted reaches that panel directly.
       * @param {{ version: number, pending: boolean, listeners: Set<() => void> }} channel
       * @param {string} target - view to switch to.
       * @returns {() => void} unsubscribe.
       */
      const followRequests = (channel, target) => {
        const apply = () => {
          setView(target)
          setTimeout(() => { inputRef.current?.focus?.() }, 0)
        }
        channel.listeners.add(apply)
        if (channel.pending) {
          channel.pending = false
          apply()
        }
        return () => { channel.listeners.delete(apply) }
      }

      // A Ctrl+Shift+N request opens the search view and focuses the box once painted.
      React.useEffect(() => followRequests(focusRequests, 'search'), [])

      // Ctrl+E is the same hand-off for the recent list: switch view, then focus
      // its filter box so typing narrows the list immediately.
      React.useEffect(() => followRequests(recentRequests, 'recent'), [])
      // Double Shift (the IDEA gesture, bound in `apply`) lands on the merged
      // view with its box focused, so a user can type straight after the gesture.
      React.useEffect(() => followRequests(everywhereRequests, 'everywhere'), [])

      // Ctrl+Shift+F is the find-in-path hand-off, same shape as the other two.
      React.useEffect(() => followRequests(textRequests, 'text'), [])

      React.useEffect(() => {
        let alive = true
        post('/health')
          .then((data) => { if (alive) setConnected(data) })
          .catch((cause) => {
            if (!alive) return
            setConnected(false)
            setError(String(cause.message || cause))
          })
        return () => { alive = false }
      }, [])

      // Ask the host what this install is missing. It runs once per panel mount,
      // and the answer is only surfaced when something is actually wrong.
      React.useEffect(() => {
        let alive = true
        post('/env/check')
          .then((data) => { if (alive) setEnv(data) })
          .catch(() => { /* the health row already reports an unreachable host */ })
        return () => { alive = false }
      }, [])

      async function loadGit() {
        setBusy(true)
        setError('')
        setDiff('')
        setSelected('')
        try {
          const next = await post('/git/status', ask)
          setRepo(next)
          if (next.isRepo === true) {
            try {
              const found = await post('/git/modules', ask)
              setModules(Array.isArray(found.modules) ? found.modules : [])
            } catch {
              setModules([])
            }
          } else {
            setModules([])
          }
        } catch (cause) {
          setError(String(cause.message || cause))
          setRepo(null)
        } finally {
          setBusy(false)
        }
      }

      async function loadDiff(change) {
        setSelected(change.path)
        setDiff('')
        setDiffNote('')
        setError('')
        setDiffBusy(true)
        try {
          const data = await post('/git/diff', { ...ask, path: change.path, staged: change.staged })
          setDiff(data.diff || '')
          // Untracked files have nothing to diff against; say so instead of an
          // empty card, and point at the double-click that opens them.
          if (change.untracked === true) setDiffNote(t('untrackedNoDiff'))
        } catch (cause) {
          setError(String(cause.message || cause))
        } finally {
          setDiffBusy(false)
        }
      }

      React.useEffect(() => {
        void loadGit()
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [sessionId])

      // The identity of the class search these states belong to. The workspace root
      // is not part of the key, but a hit below does require the same root: an empty
      // root means "the session's default root", not "unknown".
      const searchKey = searchKeyOf([sessionId, query, kindFilter, page, pageSize])

      // Debounced search; a stale index keeps answering while the host
      // reconciles in the background, so the list is refreshed when that lands.
      React.useEffect(() => {
        // This effect owns `searching`, which drives the header's refresh button.
        // Abandoning a request (a view change or a cleared box) skips the reply's
        // own `finally`, so the flag is cleared here rather than left set for
        // every other view, where the button would look permanently dead.
        if (view !== 'search') {
          setSearching(false)
          return undefined
        }
        if (query.trim() === '') {
          setResults([])
          setIndex(null)
          setSearching(false)
          return undefined
        }
        // Coming back to the panel must not repeat a query the user already
        // waited for: the remembered page answers it, when it is the same
        // question for the same workspace. A refresh empties it (see `refresh`).
        // The root must match exactly: a cleared root is the session default, so
        // serving the page fetched from another root would list files that this
        // root cannot open.
        if (searchMemory.key === searchKey && searchMemory.data !== null
          && searchMemory.data.rebuilding !== true
          && root === searchMemory.root) {
          setIndex(searchMemory.data)
          setResults(searchMemory.results)
          setTotal(searchMemory.total)
          setOtherKinds(searchMemory.otherKinds)
          setSearching(false)
          // The remembered page is a fresh answer, so an error from a later
          // query must not sit in the footer next to it.
          setError('')
          return undefined
        }
        let alive = true
        let timer
        const run = async () => {
          setSearching(true)
          setError('')
          try {
            const data = await post('/index/search', {
              ...ask,
              query,
              offset: page * pageSize,
              limit: pageSize,
              kinds: kindFilter === '' ? undefined : [kindFilter],
            })
            if (!alive) return
            setIndex(data)
            if (data.state === 'ready') {
              const rows = Array.isArray(data.results) ? data.results : []
              const total = Number(data.total ?? 0)
              let otherKinds = 0
              // An empty filtered page is usually "the type filter is too narrow",
              // so count the unfiltered matches and offer to widen it.
              if (total === 0 && kindFilter !== '') {
                try {
                  const wide = await post('/index/search', { ...ask, query, offset: 0, limit: 1 })
                  if (!alive) return
                  otherKinds = Number(wide.total ?? 0)
                } catch {
                  otherKinds = 0
                }
              }
              if (!alive) return
              setResults(rows)
              setTotal(total)
              setActive(0)
              setOtherKinds(otherKinds)
              searchMemory.key = searchKey
              searchMemory.root = root
              searchMemory.data = data
              searchMemory.results = rows
              searchMemory.total = total
              searchMemory.otherKinds = otherKinds
              if (data.rebuilding === true) timer = setTimeout(() => { void run() }, BUILD_POLL_MS)
            } else {
              setResults([])
              setTotal(0)
              timer = setTimeout(() => { void run() }, BUILD_POLL_MS)
            }
          } catch (cause) {
            if (alive) setError(String(cause.message || cause))
          } finally {
            if (alive) setSearching(false)
          }
        }
        timer = setTimeout(() => { void run() }, DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [query, view, root, sessionId, nonce, kindFilter, page, pageSize])

      // IDEA preview: the highlighted row shows its declaration in place, so the
      // result list keeps the whole width of its half.
      React.useEffect(() => {
        if (view !== 'search') return undefined
        const entry = results[active]
        if (entry === undefined) {
          setPreview(null)
          return undefined
        }
        let alive = true
        setPreviewBusy(true)
        const timer = setTimeout(() => {
          post('/index/preview', { ...ask, file: entry.file, line: entry.line })
            .then((data) => { if (alive) setPreview({ entry, data }) })
            .catch(() => { if (alive) setPreview(null) })
            .finally(() => { if (alive) setPreviewBusy(false) })
        }, PREVIEW_DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [active, results, view, root, sessionId])

      // "Go to File" asks the walk, so it answers even before a language index
      // exists, and it pages the same way the class search does.
      React.useEffect(() => {
        if (view !== 'files') return undefined
        // An empty box is not "nothing to show": the list has always answered it
        // with the workspace, and the tree must do the same or switching to 目录
        // looks like the view is broken. The reply caps the tree at
        // FILE_TREE_MAX and says so, so a big workspace stays honest instead of
        // silently drawing a partial tree.
        let alive = true
        let timer
        // While the host reports `pending` the listing is still being walked, so
        // the view keeps its spinner instead of flashing "no files".
        let waiting = false
        const run = async () => {
          setSearching(true)
          setError('')
          // The tree draws every match at once — a page boundary would cut a
          // directory in half — so it asks for the set (`paths`) instead of a
          // page, and keeps the pager out of the way.
          const tree = fileMode !== 'list'
          try {
            const data = await post('/index/files', {
              ...ask,
              query: fileQuery,
              offset: tree ? 0 : filePage * filePageSize,
              limit: tree ? undefined : filePageSize,
              paths: tree ? true : undefined,
            })
            if (!alive) return
            waiting = data.pending === true
            const resolved = typeof data.root === 'string' ? data.root : ''
            if (fileRootRef.current !== '' && resolved !== '' && resolved !== fileRootRef.current) setFileExpanded(new Set())
            fileRootRef.current = resolved
            // A host older than 1.3 answers a tree request with a page and no
            // `paths`. Drawing an empty tree with a non-zero total would look
            // like "no files"; the list is the view that always worked.
            const treePaths = tree && Array.isArray(data.paths) ? data.paths : null
            if (tree && treePaths === null) setFileMode('list')
            setFileResults(treePaths === null
              ? (data.results ?? [])
              : treePaths.map((file) => ({ file, score: 0 })))
            setFileTotal(data.total ?? 0)
            setFileTruncated(data.truncated === true)
            setFileModules(Array.isArray(data.modules) ? data.modules : [])
            setFilePathsTruncated(data.pathsTruncated === true)
            setFileActive(0)
            // The host answers `pending` on a cold root instead of walking inside
            // the request (that walk was 1.8–2.4 s), so ask again until the
            // background walk lands.
            if (waiting) timer = setTimeout(() => { void run() }, BUILD_POLL_MS)
          } catch (cause) {
            // A failed re-poll must not leave the spinner up for ever: `waiting`
            // is only cleared by a successful reply otherwise.
            waiting = false
            if (alive) setError(String(cause.message || cause))
          } finally {
            if (alive && !waiting) setSearching(false)
          }
        }
        timer = setTimeout(() => { void run() }, DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [fileQuery, view, root, sessionId, nonce, filePage, filePageSize, fileMode])

      React.useEffect(() => {
        if (view !== 'files') return undefined
        const hit = fileResults[fileActive]
        if (hit === undefined) {
          setFilePreview(null)
          return undefined
        }
        let alive = true
        setFilePreviewBusy(true)
        const timer = setTimeout(() => {
          post('/index/preview', { ...ask, file: hit.file, line: 1 })
            .then((data) => { if (alive) setFilePreview({ entry: { file: hit.file, line: 1, name: splitPath(hit.file).name }, data }) })
            .catch(() => { if (alive) setFilePreview(null) })
            .finally(() => { if (alive) setFilePreviewBusy(false) })
        }, PREVIEW_DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [fileActive, fileResults, view, root, sessionId])

      // Recent files are host state (they outlive the page), so opening the view
      // re-reads the list instead of trusting a copy from the last visit.
      React.useEffect(() => {
        if (view !== 'recent') return undefined
        let alive = true
        setRecentBusy(true)
        post('/recent/list', { root, sessionId, limit: RECENT_KEPT })
          .then((data) => {
            if (!alive) return
            setRecent(Array.isArray(data.entries) ? data.entries : [])
            setRecentActive(0)
          })
          .catch((cause) => { if (alive) setError(String(cause.message || cause)) })
          .finally(() => { if (alive) setRecentBusy(false) })
        return () => { alive = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [view, root, sessionId, nonce])

      /** The host's MRU order, narrowed by the box; matching spans name and path. */
      const recentShown = React.useMemo(() => {
        const needle = recentQuery.trim().toLowerCase()
        if (needle === '') return recent
        return recent.filter((entry) => {
          const hay = `${entry.name ?? ''} ${entry.fqcn ?? ''} ${entry.file ?? ''}`.toLowerCase()
          return hay.includes(needle)
        })
      }, [recent, recentQuery])

      // The same preview seat the other lists use, so a recent row shows its code
      // without opening it.
      React.useEffect(() => {
        if (view !== 'recent') return undefined
        const entry = recentShown[recentActive]
        if (entry === undefined) {
          setRecentPreview(null)
          return undefined
        }
        let alive = true
        setRecentPreviewBusy(true)
        const timer = setTimeout(() => {
          post('/index/preview', { root, sessionId, file: entry.file, line: entry.line })
            .then((data) => {
              if (!alive) return
              setRecentPreview({
                entry: { file: entry.file, line: entry.line, name: entry.name || splitPath(entry.file).name },
                data,
              })
            })
            .catch(() => { if (alive) setRecentPreview(null) })
            .finally(() => { if (alive) setRecentPreviewBusy(false) })
        }, PREVIEW_DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [recentActive, recentShown, view, root, sessionId])

      // Search everywhere merges the three lists that already answer a query; it
      // adds no walk and no parse, so a keystroke costs the same two memory
      // lookups the single views do, run together.
      React.useEffect(() => {
        if (view !== 'everywhere') return undefined
        let alive = true
        let poll
        let waiting = false
        const run = () => {
          setEverywhereBusy(true)
          const needle = everywhereQuery.trim()
          const tasks = [post('/recent/list', { root, sessionId, limit: RECENT_KEPT })]
          if (needle !== '') {
            tasks.push(post('/index/search', { root, sessionId, query: needle, limit: EVERYWHERE_KEPT, offset: 0 }))
            tasks.push(post('/index/files', { root, sessionId, query: needle, limit: EVERYWHERE_KEPT, offset: 0 }))
          }
          Promise.all(tasks)
            .then(([recentData, classData, fileData]) => {
              if (!alive) return
              setEverywhere({
                recent: recentData !== null && recentData !== undefined && Array.isArray(recentData.entries) ? recentData.entries : [],
                classes: classData !== null && classData !== undefined && Array.isArray(classData.results) ? classData.results : [],
                files: fileData !== null && fileData !== undefined && Array.isArray(fileData.results) ? fileData.results : [],
                totalClasses: Number(classData?.total ?? 0),
                totalFiles: Number(fileData?.total ?? 0),
                state: classData?.state ?? 'ready',
              })
              setEverywhereActive(0)
              // Ask again while either half is still short of data: the file half
              // answers `pending` while the workspace walk runs, and the class half
              // answers `building`/`rebuilding` until the index catches up. Polling
              // on the file flag alone left the Classes group empty with no retry.
              waiting = fileData?.pending === true || classData?.state === 'building' || classData?.rebuilding === true
              if (waiting) poll = setTimeout(run, BUILD_POLL_MS)
            })
            .catch((cause) => {
              waiting = false
              if (alive) setError(String(cause.message || cause))
            })
            .finally(() => { if (alive && !waiting) setEverywhereBusy(false) })
        }
        const timer = setTimeout(run, DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
          clearTimeout(poll)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [view, everywhereQuery, root, sessionId, nonce])

      /**
       * The merged list, grouped the way IDEA shows it: declarations, then paths,
       * then recently opened files. An empty box starts from the recent list, so
       * the gesture is useful before the user types anything.
       */
      const everywhereGroups = React.useMemo(() => {
        const data = everywhere
        const needle = everywhereQuery.trim().toLowerCase()
        const recentRows = (data === null ? [] : data.recent)
          .filter((entry) => needle === ''
            || `${entry.name ?? ''} ${entry.fqcn ?? ''} ${entry.file ?? ''}`.toLowerCase().includes(needle))
          .slice(0, needle === '' ? 12 : 5)
          .map((entry) => ({ type: 'recent', entry }))
        const classRows = (data === null ? [] : data.classes).map((entry) => ({ type: 'class', entry }))
        const fileRows = (data === null ? [] : data.files).map((hit) => ({
          type: 'file',
          entry: { file: hit.file, line: 1, name: splitPath(hit.file).name, fqcn: '', kind: '' },
        }))
        const groups = []
        if (needle === '') {
          if (recentRows.length > 0) groups.push({ key: 'recent', title: 'everywhereRecent', rows: recentRows })
        } else {
          if (classRows.length > 0) groups.push({ key: 'class', title: 'everywhereClasses', rows: classRows })
          if (fileRows.length > 0) groups.push({ key: 'file', title: 'everywhereFiles', rows: fileRows })
          if (recentRows.length > 0) groups.push({ key: 'recent', title: 'everywhereRecent', rows: recentRows })
        }
        return groups
      }, [everywhere, everywhereQuery])

      /** Group order is the keyboard order: ↓ walks across groups, not within one. */
      const everywhereFlat = React.useMemo(() => {
        const flat = []
        for (const group of everywhereGroups) {
          for (const row of group.rows) flat.push(row)
        }
        return flat
      }, [everywhereGroups])

      /**
       * The picker's rows after its own filter. An empty needle keeps the host's
       * order (subject first, then breadth-first subtypes); otherwise the best
       * fuzzy match wins, and the subject is only kept when it matches too.
       */
      const pickerShown = React.useMemo(() => {
        if (picker === null) return []
        const needle = String(picker.query ?? '').trim()
        if (needle === '') return picker.items
        const scored = []
        for (const item of picker.items) {
          const score = fuzzyScore(`${item.name ?? ''} ${item.fqcn ?? ''} ${item.file ?? ''}`, needle)
          if (score !== null) scored.push({ item, score })
        }
        scored.sort((left, right) => right.score - left.score)
        return scored.map((entry) => entry.item)
      }, [picker])

      // The highlight previews itself, exactly like the single views.
      React.useEffect(() => {
        if (view !== 'everywhere') return undefined
        const row = everywhereFlat[everywhereActive]
        if (row === undefined) {
          setEverywherePreview(null)
          return undefined
        }
        let alive = true
        setEverywherePreviewBusy(true)
        const timer = setTimeout(() => {
          post('/index/preview', { root, sessionId, file: row.entry.file, line: row.entry.line ?? 1 })
            .then((data) => { if (alive) setEverywherePreview({ entry: row.entry, data }) })
            .catch(() => { if (alive) setEverywherePreview(null) })
            .finally(() => { if (alive) setEverywherePreviewBusy(false) })
        }, PREVIEW_DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [everywhereActive, everywhereFlat, view, root, sessionId])

      // "Find in path" reads file contents, so it runs only while the view is
      // open, and with a longer debounce: each query is a bounded workspace scan.
      React.useEffect(() => {
        // Every re-run is a new search: bump the generation first, so a reply from
        // the previous one (a scan still on the wire) can tell it is stale.
        const generation = textRun.current.generation + 1
        textRun.current.generation = generation
        textRun.current.replyGeneration = -1
        if (view !== 'text') return undefined
        const needle = textQuery
        if (needle.trim() === '') {
          setTextReply(null)
          setTextBusy(false)
          return undefined
        }
        let alive = true
        let poll
        // Keeps the scan spinner up across the re-polls of a cold listing.
        let waiting = false
        // Busy from the keystroke, not from the moment the debounce fires: the strip
        // on screen still belongs to the previous query, and its button would send
        // that query's cursor.
        setTextBusy(true)
        const run = () => {
          setTextBusy(true)
          post('/index/text', { root, sessionId, query: needle, caseSensitive: textCase, regex: textRegex })
            .then((data) => {
              if (!alive) return
              waiting = data.pending === true
              if (!waiting) textRun.current.replyGeneration = generation
              // The scan that just answered worked, so a failure left over from an
              // earlier query would sit in the status bar next to the new rows.
              setError('')
              setTextReply(data)
              setTextActive(0)
              // Cold root: the host starts the workspace walk and answers `pending`
              // rather than scanning nothing, so ask again when it lands.
              if (waiting) poll = setTimeout(run, BUILD_POLL_MS)
            })
            .catch((cause) => {
              waiting = false
              if (!alive) return
              textRun.current.replyGeneration = -1
              setTextReply(null)
              setError(String(cause.message || cause))
            })
            .finally(() => { if (alive && !waiting) setTextBusy(false) })
        }
        const timer = setTimeout(run, TEXT_DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
          clearTimeout(poll)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [view, textQuery, textCase, textRegex, root, sessionId, nonce, textRestart])

      /** Matches grouped by file, in the order the host reported them. */
      const textGroups = React.useMemo(() => {
        const data = textReply
        if (data === null || !Array.isArray(data.matches)) return []
        const groups = []
        let current = null
        data.matches.forEach((match, at) => {
          if (current === null || current.file !== match.file) {
            current = { file: match.file, rows: [] }
            groups.push(current)
          }
          current.rows.push({ match, at })
        })
        return groups
      }, [textReply])

      /** The keyboard walks the flattened list, across the file groups. */
      const textFlat = React.useMemo(() => textGroups.flatMap((group) => group.rows.map((row) => row.match)), [textGroups])

      // The highlighted match previews its file at the matched line.
      React.useEffect(() => {
        if (view !== 'text') return undefined
        const match = textFlat[textActive]
        if (match === undefined) {
          setTextPreview(null)
          return undefined
        }
        let alive = true
        setTextPreviewBusy(true)
        const timer = setTimeout(() => {
          post('/index/preview', { root, sessionId, file: match.file, line: match.line })
            .then((data) => { if (alive) setTextPreview({ entry: { file: match.file, line: match.line, name: splitPath(match.file).name }, data }) })
            .catch(() => { if (alive) setTextPreview(null) })
            .finally(() => { if (alive) setTextPreviewBusy(false) })
        }, PREVIEW_DEBOUNCE_MS)
        return () => {
          alive = false
          clearTimeout(timer)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [textActive, textFlat, view, root, sessionId])

      // IDEA behaviour: the root is announced as soon as the panel opens, so a
      // cold index builds in the background even before the first keystroke.
      React.useEffect(() => {
        let alive = true
        post('/index/start', { root, sessionId })
          .then((data) => { if (alive) setIndex((previous) => ({ ...(previous ?? data), ...data })) })
          .catch(() => {})
        return () => { alive = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [root, sessionId])

      /**
       * Open one hit as its own sidebar tab: the tab carries the workspace and
       * the declaration position, its body fetches the file, its title seat
       * shows `Name.java:42`.
       */
      function openEntry(entry) {
        if (entry === undefined) return
        const right = hostContext?.sidebarRight
        if (right === undefined) {
          setError('the sidebar is not available')
          return
        }
        const payload = {
          root: root === '' ? '' : root,
          sessionId,
          file: entry.file,
          line: entry.line,
          className: entry.name,
          fqcn: entry.fqcn,
          kind: entry.kind,
        }
        rememberRecent(entry)
        const token = rememberFile(payload)
        right.openTab(FILE_KIND, { params: { ...payload, token } })
      }

      function onSearchKey(event) {
        if (event.key === 'ArrowDown' && results.length > 0) {
          event.preventDefault()
          setActive((current) => Math.min(current + 1, results.length - 1))
        } else if (event.key === 'ArrowUp' && results.length > 0) {
          event.preventDefault()
          setActive((current) => Math.max(current - 1, 0))
        } else if (event.key === 'Enter') {
          event.preventDefault()
          openEntry(results[active])
        }
      }

      /** A new query starts from the first page, like IDEA's search box. */
      function changeQuery(text) {
        setQuery(text)
        setPage(0)
      }

      function chooseKind(kind) {
        setKindFilter(kind)
        setPage(0)
      }

      function choosePageSize(size) {
        setPageSize(size)
        setPage(0)
      }

      function changeFileQuery(text) {
        setFileQuery(text)
        setFilePage(0)
      }

      function chooseFilePageSize(size) {
        setFilePageSize(size)
        setFilePage(0)
      }

      function openFileHit(hit) {
        if (hit === undefined) return
        const right = hostContext?.sidebarRight
        if (right === undefined) return
        const payload = { root, sessionId, file: hit.file, line: 1, className: '', fqcn: '', kind: '' }
        rememberRecent({ file: hit.file, line: 1, name: splitPath(hit.file).name })
        const token = rememberFile(payload)
        right.openTab(FILE_KIND, { params: { ...payload, token } })
      }

      /**
       * Open one text match at its line. It is a file position, not a
       * declaration, so the tab carries no class metadata.
       */
      function openTextMatch(match) {
        if (match === undefined) return
        const right = hostContext?.sidebarRight
        if (right === undefined) {
          setError('the sidebar is not available')
          return
        }
        const payload = {
          root: root === '' ? '' : root,
          sessionId,
          file: match.file,
          line: match.line,
          className: '',
          fqcn: '',
          kind: '',
        }
        rememberRecent({ file: match.file, line: match.line, name: splitPath(match.file).name })
        const token = rememberFile(payload)
        right.openTab(FILE_KIND, { params: { ...payload, token } })
      }

      /**
       * Scan the rest of the workspace.
       *
       * The host reads the file list in budget-sized pieces; the reply that
       * stopped early carries the cursor it stopped at, so continuing is one more
       * request and one merge — the boundary file is re-read but deduped, and
       * nothing already on screen is thrown away.
       *
       * Bound to the search it continues: while the request is on the wire the
       * user can refine or clear the query, and the answer then belongs to a page
       * that is no longer on screen. The generation check drops it instead of
       * appending one query's rows under another query's heading.
       */
      function searchMoreText() {
        const data = textReply
        const run = textRun.current
        if (data === null || run.more) return
        if (run.replyGeneration !== run.generation) return
        const cursor = data.next
        if (cursor === null || cursor === undefined) return
        const generation = run.generation
        run.more = true
        setTextMore(true)
        post('/index/text', {
          root,
          sessionId,
          query: textQuery,
          caseSensitive: textCase,
          regex: textRegex,
          start: cursor,
          // The path survives a refreshed listing where a bare index would not.
          startFile: data.nextFile ?? undefined,
          // Which listing the page on screen read: if the indexer replaced the
          // list in between, the host says so and the panel stops claiming it read
          // the workspace instead of quietly leaving files unread.
          listing: data.listingId ?? undefined,
          budgetMs: TEXT_MORE_BUDGET_MS,
        })
          .then((next) => {
            if (textRun.current.generation !== generation) return
            setError('')
            setTextReply((current) => mergeTextReply(current, next, cursor))
          })
          .catch((cause) => {
            // The failure belongs to the page that asked, like the answer: a
            // banner under a query that never ran it would be a lie.
            if (textRun.current.generation !== generation) return
            setError(String(cause.message || cause))
          })
          .finally(() => {
            run.more = false
            setTextMore(false)
          })
      }

      /**
       * Start the scan over, after the host reported that the file list moved under
       * it. Clearing the page and re-running the effect is the honest answer: the
       * positions the old cursor knew mean nothing against the new list.
       */
      function restartText() {
        const run = textRun.current
        if (run.more || textBusy) return
        setTextReply(null)
        setTextBusy(true)
        setTextRestart((current) => current + 1)
      }

      function onTextKey(event) {
        if (event.key === 'ArrowDown' && textFlat.length > 0) {
          event.preventDefault()
          setTextActive((current) => Math.min(current + 1, textFlat.length - 1))
        } else if (event.key === 'ArrowUp' && textFlat.length > 0) {
          event.preventDefault()
          setTextActive((current) => Math.max(current - 1, 0))
        } else if (event.key === 'Enter') {
          event.preventDefault()
          openTextMatch(textFlat[textActive])
        }
      }

      /**
       * Record one open in the host's MRU list. Failure is invisible on purpose:
       * losing a history entry must never interrupt opening a file.
       */
      function rememberRecent(entry, atRoot = root) {
        void post('/recent/touch', {
          root: atRoot,
          sessionId,
          entry: {
            file: entry.file,
            line: entry.line ?? 1,
            name: entry.name ?? '',
            fqcn: entry.fqcn ?? '',
            kind: entry.kind ?? '',
          },
        }).catch(() => {})
      }

      /** Open a recent row: it is a declaration hit, so the class path reuses it. */
      function openRecent(entry) {
        if (entry === undefined) return
        openEntry(entry)
      }

      function onRecentKey(event) {
        if (event.key === 'ArrowDown' && recentShown.length > 0) {
          event.preventDefault()
          setRecentActive((current) => Math.min(current + 1, recentShown.length - 1))
        } else if (event.key === 'ArrowUp' && recentShown.length > 0) {
          event.preventDefault()
          setRecentActive((current) => Math.max(current - 1, 0))
        } else if (event.key === 'Enter') {
          event.preventDefault()
          openRecent(recentShown[recentActive])
        }
      }

      /** A merged row opens by its own kind: a path has no declaration to carry. */
      function openEverywhereRow(row) {
        if (row === undefined) return
        if (row.type === 'file') {
          openFileHit(row.entry)
          return
        }
        openEntry(row.entry)
      }

      function onEverywhereKey(event) {
        if (event.key === 'ArrowDown' && everywhereFlat.length > 0) {
          event.preventDefault()
          setEverywhereActive((current) => Math.min(current + 1, everywhereFlat.length - 1))
        } else if (event.key === 'ArrowUp' && everywhereFlat.length > 0) {
          event.preventDefault()
          setEverywhereActive((current) => Math.max(current - 1, 0))
        } else if (event.key === 'Enter') {
          event.preventDefault()
          openEverywhereRow(everywhereFlat[everywhereActive])
        }
      }

      /** Open the type hierarchy of one declaration in its own tab. */
      function openHierarchy(type) {
        if (openHierarchyTab(type, { root, sessionId }) !== true) setError(t('hierarchyUnavailable'))
      }

      /**
       * Right-click → "Show implementations": ask the host for the type's
       * subtypes and let the user narrow them in a small filter box first, then
       * open the chosen implementation's source. When there is nothing to choose
       * from — or the index is still building — the hierarchy tab is the better
       * answer, so that path opens directly.
       */
      async function showHierarchy(entry) {
        const subject = { name: String(entry?.name || ''), fqcn: String(entry?.fqcn || '') }
        if (subject.name === '' && subject.fqcn === '') {
          openHierarchy(entry)
          return
        }
        let data = null
        try {
          data = await post('/index/hierarchy', { root, sessionId, fqcn: subject.fqcn, name: subject.name })
        } catch (cause) {
          setError(String(cause && cause.message ? cause.message : cause))
          return
        }
        const subtypes = Array.isArray(data?.subtypes) ? data.subtypes : []
        if (data === null || data.state !== 'ready' || subtypes.length === 0) {
          openHierarchy(entry)
          return
        }
        // The subject stays the first row, so picking the class the user
        // right-clicked opens its own source instead of a graph of itself.
        setPicker({ subject, items: [entry, ...subtypes], query: '', active: 0 })
      }

      /** Close the picker without opening anything. */
      function closePicker() {
        setPicker(null)
      }

      /**
       * Open the class the user picked as source, at its declaration line.
       * IDEA's Go To Implementation lands on the implementation's code, which is
       * what the right-click flow is for; the hierarchy of the same type stays
       * one context-menu click away in the picker itself.
       */
      function openPickerItem(item) {
        if (item === null || item === undefined) return
        setPicker(null)
        if (typeof item.file === 'string' && item.file !== '') {
          openEntry({ file: item.file, line: item.line, name: item.name, fqcn: item.fqcn, kind: item.kind })
          return
        }
        // A row without a file (a stale cache entry) still has a hierarchy.
        openHierarchy({ name: item.name, fqcn: item.fqcn, file: item.file, line: item.line, kind: item.kind })
      }

      /**
       * A picker row's hierarchy, reached from the row's context menu: the pick
       * itself opens source now, so the graph needs its own door.
       */
      function showPickerHierarchy(item) {
        if (item === null || item === undefined) return
        setPicker(null)
        openHierarchy({ name: item.name, fqcn: item.fqcn, file: item.file, line: item.line, kind: item.kind })
      }

      /** ↑/↓ move the highlight, Enter opens, Esc closes. */
      function onPickerKey(event) {
        const rows = pickerShown
        if (event.key === 'Escape') {
          event.preventDefault()
          closePicker()
        } else if (event.key === 'ArrowDown' && rows.length > 0) {
          event.preventDefault()
          setPicker((current) => current === null ? current : { ...current, active: Math.min(current.active + 1, rows.length - 1) })
        } else if (event.key === 'ArrowUp' && rows.length > 0) {
          event.preventDefault()
          setPicker((current) => current === null ? current : { ...current, active: Math.max(current.active - 1, 0) })
        } else if (event.key === 'Enter') {
          event.preventDefault()
          openPickerItem(rows[picker?.active ?? 0])
        }
      }

      function onFileKey(event) {        if (event.key === 'ArrowDown' && fileResults.length > 0) {
          event.preventDefault()
          setFileActive((current) => Math.min(current + 1, fileResults.length - 1))
        } else if (event.key === 'ArrowUp' && fileResults.length > 0) {
          event.preventDefault()
          setFileActive((current) => Math.max(current - 1, 0))
        } else if (event.key === 'Enter') {
          event.preventDefault()
          openFileHit(fileResults[fileActive])
        }
      }

      /**
       * Git changes are not (necessarily) Java, and a change may be untracked
       * with an empty diff: open it as a read-only code tab straight away.
       */
      function openChangedFile(change) {
        const right = hostContext?.sidebarRight
        if (right === undefined) return
        const base = repo !== null && typeof repo.repo === 'string' && repo.repo !== '' ? repo.repo : root
        const payload = { root: base, sessionId, file: change.path, line: 1, className: '', fqcn: '', kind: '' }
        // The MRU is keyed by the workspace root; a repository nested below it
        // would file the entry under a root the recent view never reads.
        if (base === root) rememberRecent({ file: change.path, line: 1, name: splitPath(change.path).name })
        const token = rememberFile(payload)
        right.openTab(FILE_KIND, { params: { ...payload, token } })
      }

      /** Refresh means "re-read Git" on the Git view and "re-run the query" here. */
      function refresh() {
        if (view === 'git') {
          void loadGit()
          return
        }
        // The remembered page would otherwise answer this "refresh" from the
        // browser cache, which is exactly what the user asked it not to do.
        forgetSearchMemory()
        setNonce((current) => current + 1)
      }

      function segmentButton(active, label, onClick) {
        return h('button', {
          type: 'button',
          style: { ...styles.segment, ...(active ? styles.segmentActive : null) },
          onClick,
          'aria-pressed': active === true,
        }, label)
      }

      const headerBar = h('div', { style: styles.header },
        h('div', { style: styles.segmented },
          h('button', {
            type: 'button',
            style: { ...styles.segment, ...(view === 'everywhere' ? styles.segmentActive : null), padding: '4px 7px' },
            title: t('searchEverywhere'),
            'aria-label': t('searchEverywhere'),
            'aria-pressed': view === 'everywhere',
            onClick: () => {
              setView('everywhere')
              setTimeout(() => { inputRef.current?.focus?.() }, 0)
            },
          }, h(Icon, { name: 'search', size: 12 })),
          segmentButton(view === 'files', t('filesTab'), () => setView('files')),
          segmentButton(view === 'search', t('searchTab'), () => setView('search')),
          segmentButton(view === 'text', t('textTab'), () => setView('text')),
          segmentButton(view === 'recent', t('recentTab'), () => setView('recent')),
          segmentButton(view === 'git',
            t('gitTab'),
            () => setView('git')),
          repo !== null && repo.isRepo && view === 'git' && repo.changes.length > 0
            ? h('span', { style: styles.count }, String(repo.changes.length))
            : null,
          view === 'recent' && recent.length > 0
            ? h('span', { style: styles.count }, String(recent.length))
            : null,
        ),
        h('span', { style: { flex: '1 1 auto' } }),
        // An explicit refresh is the way past the remembered search page: it
        // forgets the cache and asks the host again, so a class added on disk
        // shows up without editing the query.
        h('button', {
          type: 'button',
          style: styles.iconButton,
          title: t('refresh'),
          'aria-label': t('refresh'),
          disabled: searching,
          onClick: refresh,
        }, h(Icon, { name: 'refresh', size: 12 })),
      )

      // Search, files, recent and the merged view share one input shell; only the
      // value, the placeholder and the key handler differ per view.
      const inputModel = view === 'files'
        ? { placeholder: t('filePlaceholder'), value: fileQuery, change: changeFileQuery, keys: onFileKey }
        : view === 'text'
          ? {
              placeholder: t('textPlaceholder'),
              value: textQuery,
              change: (text) => { setTextQuery(text); setTextActive(0) },
              keys: onTextKey,
            }
        : view === 'recent'
          ? {
              placeholder: t('recentPlaceholder'),
              value: recentQuery,
              change: (text) => { setRecentQuery(text); setRecentActive(0) },
              keys: onRecentKey,
            }
          : view === 'everywhere'
            ? {
                placeholder: t('everywherePlaceholder'),
                value: everywhereQuery,
                change: (text) => { setEverywhereQuery(text); setEverywhereActive(0) },
                keys: onEverywhereKey,
              }
            : { placeholder: t('searchPlaceholder'), value: query, change: changeQuery, keys: onSearchKey }

      const inputRow = (view === 'search' || view === 'files' || view === 'recent' || view === 'everywhere' || view === 'text')
        ? h('div', { style: styles.inputRow },
            h('div', { style: styles.inputShell },
              h(Icon, { name: 'search', size: 13 }),
              h('input', {
                style: styles.input,
                placeholder: inputModel.placeholder,
                value: inputModel.value,
                spellCheck: false,
                ref: inputRef,
                'aria-label': inputModel.placeholder,
                onChange: (event) => { inputModel.change(event.target.value) },
                onKeyDown: inputModel.keys,
              }),
              inputModel.value.length > 0
                ? h('button', {
                    type: 'button',
                    style: { ...styles.iconButton, width: '20px', height: '20px', color: LABEL_3 },
                    title: t('clear'),
                    'aria-label': t('clear'),
                    onClick: () => {
                      inputModel.change('')
                      inputRef.current?.focus?.()
                    },
                  }, h(Icon, { name: 'close', size: 12 }))
                : null,
            ),
          )
        : h('div', { style: styles.inputRow },
            h('div', { style: styles.inputShell },
              h(Icon, { name: 'folder', size: 13 }),
              h('input', {
                style: styles.input,
                placeholder: t('repoPathHint'),
                value: root,
                spellCheck: false,
                'aria-label': t('repoPath'),
                onChange: (event) => setRoot(event.target.value),
                onKeyDown: (event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void loadGit()
                  }
                },
              }),
            ),
          )

      // "Find in path" options: the two toggles IDEA puts next to the box, plus
      // the scan report (how much was read, how long it took).
      const textToggle = (label, on, toggle) => h('button', {
        type: 'button',
        style: { ...styles.kindChip, ...(on ? styles.kindChipActive : null) },
        onClick: toggle,
        'aria-pressed': on,
      }, label)

      const textOptions = view === 'text'
        ? h('div', { style: styles.kindBar },
            textToggle(t('textCase'), textCase, () => { setTextCase((current) => !current); setTextActive(0) }),
            textToggle(t('textRegex'), textRegex, () => { setTextRegex((current) => !current); setTextActive(0) }),
            h('span', { style: { flex: '1 1 auto' } }),
            textReply !== null && typeof textReply.total === 'number'
              ? h('span', { style: styles.sectionCount },
                  fill(t('textSummary'), {
                    total: textReply.total,
                    files: textReply.files ?? 0,
                    ms: textReply.ms ?? 0,
                  }))
              : null,
          )
        : null

      const indexLine = index === null
        ? ''
        : index.state === 'building'
          ? t('indexBuilding').replace('{progress}', String(index.progress ?? 0)).replace('{files}', String(index.files ?? '?'))
          : t('indexReady')
              .replace('{total}', String(index.total ?? 0))
              .replace('{files}', String(index.files ?? 0))
              .replace('{failed}', String(index.failed ?? 0))
              .replace('{ms}', String(index.ms ?? 0))

      const progressBar = index !== null && index.state === 'building'
        ? h('div', { style: styles.progressTrack },
            h('div', { style: { ...styles.progressFill, width: `${Math.max(4, Math.min(100, index.progress ?? 0))}%` } }))
        : null

      // ----- search view -------------------------------------------------
      // IDEA behaviour: one click selects and previews on the right, Enter or a
      // double-click opens the hit in its own code tab.
      const resultRows = results.map((entry, at) => {
        const tone = kindTone(entry.kind)
        const colors = TONES[tone]
        const parts = splitPath(entry.file)
        const container = containerOf(entry)
        return h('button', {
          key: `${entry.file}:${entry.line}:${entry.fqcn}`,
          type: 'button',
          style: { ...styles.row, ...(at === active ? styles.rowActive : null) },
          onClick: () => { setActive(at) },
          onDoubleClick: () => { setActive(at); openEntry(entry) },
          title: locationOf(entry),
          onContextMenu: (event) => {
            open(event, [
              menuItem(t('openInTab'), () => { openEntry(entry) }),
              menuItem(t('hierarchyAction'), () => { showHierarchy(entry) }),
              menuItem(t('copyClass'), () => { copyEntry(entry.name, t('copyClass')) }),
              menuItem(t('copyFqcn'), () => { copyEntry(entry.fqcn, t('copyFqcn')) }),
              menuItem(t('copyPath'), () => { copyEntry(entry.file, t('copyPath')) }),
            ])
          },
        },
          h('span', { style: { ...styles.badge, color: colors.fg, background: colors.bg, borderColor: colors.border } }, kindLetter(entry.kind)),
          h('span', { style: styles.fileText },
            h('span', { style: styles.fileName }, entry.name),
            h('span', { style: styles.fileDir }, container === '' ? parts.dir : container),
          ),
          h('span', { style: { ...styles.fileDir, flex: '0 0 auto', maxWidth: '34%' } }, `${parts.dir}${parts.name}:${entry.line}`),
        )
      })

      const searchEmpty = query.trim() === ''
        ? h('div', { style: styles.centered },
            h('span', { style: { color: LABEL_3, opacity: '0.9' } }, h(Icon, { name: 'search', size: 22 })),
            h('span', { style: styles.centeredTitle }, t('emptySearchTitle')),
            h('span', { style: styles.centeredText }, t('searchHint')),
          )
        : h('div', { style: styles.hint }, searching ? t('searching') : t('noResults'))

      const truncatedHint = index !== null && index.truncated === true
        ? h('div', { style: styles.hint },
            h(Icon, { name: 'alert', size: 12 }),
            h('span', { style: { marginLeft: 4 } }, fill(t('truncatedHint'), { n: index.files ?? '', total: index.totalFiles ?? '' })),
          )
        : null

      // The filter hides every match, but wider matches exist: say so instead of
      // leaving an empty list that reads like "no such class".
      const widenedHint = kindFilter !== '' && total === 0 && otherKinds > 0
        ? h('div', { style: { ...styles.hint, alignItems: 'center' } },
            h('span', null, fill(t('otherKinds'), { n: otherKinds })),
            h('button', {
              type: 'button',
              style: { ...styles.ghostButton, marginLeft: 8, padding: '2px 8px' },
              onClick: () => chooseKind(''),
            }, t('showAllKinds')),
          )
        : null

      // "ready but reconciling": results are from the last build, the host is
      // already re-parsing what changed, and the next poll picks it up.
      const rebuildingHint = index !== null && index.rebuilding === true
        ? h('div', { style: styles.hint },
            h(Icon, { name: 'refresh', size: 11 }),
            h('span', { style: { marginLeft: 4 } }, t('rebuilding')),
          )
        : null

      const kindBar = h('div', { style: styles.kindBar },
        h('button', {
          type: 'button',
          style: { ...styles.kindChip, ...(kindFilter === '' ? styles.kindChipActive : null) },
          onClick: () => chooseKind(''),
          'aria-pressed': kindFilter === '',
        }, t('filterAll')),
        ...KIND_FILTERS.map((kind) => h('button', {
          type: 'button',
          key: kind,
          style: { ...styles.kindChip, ...(kindFilter === kind ? styles.kindChipActive : null) },
          onClick: () => chooseKind(kindFilter === kind ? '' : kind),
          'aria-pressed': kindFilter === kind,
        }, t(`filter_${kind}`))),
      )

      /** One pager for both lists: page, total and rows-per-page are per search. */
      function pagerBar(at, pages, totalRows, onPage, size, onSize) {
        if (totalRows === 0) return null
        return h('div', { style: styles.pager },
          h('button', {
            type: 'button',
            style: { ...styles.pagerButton, opacity: at === 0 ? '0.4' : '1' },
            disabled: at === 0,
            title: t('prevPage'),
            'aria-label': t('prevPage'),
            onClick: () => { onPage(Math.max(0, at - 1)) },
          }, '‹'),
          h('span', { style: styles.pagerText }, fill(t('pageInfo'), { page: at + 1, pages, total: totalRows })),
          h('button', {
            type: 'button',
            style: { ...styles.pagerButton, opacity: at + 1 >= pages ? '0.4' : '1' },
            disabled: at + 1 >= pages,
            title: t('nextPage'),
            'aria-label': t('nextPage'),
            onClick: () => { onPage(Math.min(pages - 1, at + 1)) },
          }, '›'),
          h('span', { style: { flex: '1 1 auto' } }),
          h('select', {
            style: styles.pageSelect,
            value: String(size),
            title: t('pageSize'),
            'aria-label': t('pageSize'),
            onChange: (event) => { onSize(Number(event.target.value)) },
          }, ...PAGE_SIZES.map((option) => h('option', { key: option, value: String(option) }, fill(t('pageSizeOption'), { n: option })))),
        )
      }

      const pages = Math.max(1, Math.ceil(total / pageSize))
      const pager = pagerBar(page, pages, total, setPage, pageSize, choosePageSize)

      const resultsPane = results.length === 0
        ? searchEmpty
        : h('div', { style: styles.scroll, className: SCROLL_CLASS },
            h('div', { style: styles.list }, ...resultRows),
          )

      const buildSearchView = () => h(React.Fragment, null,
        progressBar,
        truncatedHint,
        rebuildingHint,
        indexLine === '' ? null : h('div', { style: { ...styles.hint, padding: '2px 12px 6px' } }, indexLine),
        kindBar,
        widenedHint,
        h('div', { style: styles.splitRow },
          h('div', { style: styles.resultsCol }, resultsPane),
          h('div', { style: styles.previewCol },
            PreviewPane({ t, preview, busy: previewBusy, onOpen: openEntry }),
          ),
        ),
        pager,
      )

      // ----- "Go to File" view -------------------------------------------
      // The Files view offers the three shapes IDEA's project view offers: a flat
      // list, a directory tree, and one tree per Maven/Gradle module. In tree mode
      // the host sends the whole match set instead of a page, because a page
      // boundary would cut a directory in half; folders fold, and "expand all" /
      // "collapse all" work on every node at once without asking the host again.
      function fileRowAt(hit, at, depth) {
        const parts = splitPath(hit.file)
        return h('button', {
          key: hit.file,
          type: 'button',
          style: {
            ...styles.row,
            ...(at === fileActive ? styles.rowActive : null),
            ...(depth > 0 ? { paddingLeft: 8 + depth * 12 } : null),
          },
          onClick: () => { setFileActive(at) },
          onDoubleClick: () => { setFileActive(at); openFileHit(hit) },
          title: hit.file,
          onContextMenu: (event) => {
            open(event, [
              menuItem(t('openInTab'), () => { openFileHit(hit) }),
              menuItem(t('copyPath'), () => { copyEntry(hit.file, t('copyPath')) }),
            ])
          },
        },
          fileTypeTile(parts.name),
          h('span', { style: styles.fileText },
            h('span', { style: styles.fileName }, parts.name),
            parts.dir === '' ? null : h('span', { style: styles.fileDir }, parts.dir),
          ),
        )
      }

      // Building 20 000 rows for a view nobody is looking at is pure cost, so
      // the flat rows are only materialised while the Files view is on screen.
      const fileResultRows = view === 'files' && fileMode === 'list'
        ? fileResults.map((hit, at) => fileRowAt(hit, at, 0))
        : []
      /** Row index by path, so a tree leaf can highlight its own row. */
      const fileIndexOf = new Map(fileResults.map((hit, at) => [hit.file, at]))

      function toggleFileNode(key) {
        setFileExpanded((previous) => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      /** The longest module directory that prefixes a path, `''` when none does. */
      function fileModuleOf(path) {
        let best = ''
        for (const module of fileModules) {
          if (module.dir === '' || module.dir.length <= best.length) continue
          if (path === module.dir || path.startsWith(`${module.dir}/`)) best = module.dir
        }
        return best
      }

      function fileModuleName(dir) {
        if (dir === '') return t('repoRoot')
        const known = fileModules.find((module) => module.dir === dir)
        return known === undefined || known.name === '' ? dir.slice(dir.lastIndexOf('/') + 1) : known.name
      }

      /** The trees this grouping needs: one per module, or one for the workspace. */
      function fileTrees() {
        if (fileMode === 'dir') {
          const items = fileResults.map((hit) => ({ path: hit.file }))
          return [{ key: '', label: '', module: false, count: items.length, tree: compactRoot(buildChangeTree(items)) }]
        }
        const byModule = new Map()
        for (const hit of fileResults) {
          const dir = fileModuleOf(hit.file)
          // Inside a module the tree is relative to the module root, as IDEA's
          // project view shows it — otherwise every module repeats its own name
          // as the first row and `main/java/demo` never starts at the top.
          const relative = dir === '' ? hit.file : hit.file.slice(dir.length + 1)
          const item = { path: relative, full: hit.file }
          const bucket = byModule.get(dir)
          if (bucket === undefined) byModule.set(dir, [item])
          else bucket.push(item)
        }
        const dirs = [...byModule.keys()].sort((left, right) => (left === '' ? -1 : right === '' ? 1 : left.localeCompare(right)))
        return dirs.map((dir) => ({
          key: `m:${dir}`,
          label: fileModuleName(dir),
          module: true,
          count: byModule.get(dir).length,
          tree: compactRoot(buildChangeTree(byModule.get(dir))),
        }))
      }

      function renderFileTree(node, depth, keyBase) {
        const rows = []
        for (const name of [...node.dirs.keys()].sort((left, right) => left.localeCompare(right))) {
          const child = node.dirs.get(name)
          const stateKey = keyBase === '' ? child.name : `${keyBase}|${child.name}`
          const open = fileExpanded.has(stateKey)
          rows.push(h('button', {
            key: `f:${stateKey}`,
            type: 'button',
            style: { ...styles.dirRow, paddingLeft: 8 + depth * 12 },
            onClick: () => { toggleFileNode(stateKey) },
            title: child.name,
            'aria-expanded': open,
          },
            h('span', { style: styles.chevron }, open ? '▾' : '▸'),
            h('span', { style: { color: LABEL_3, display: 'inline-flex' } }, h(Icon, { name: 'folder', size: 12 })),
            h('span', { style: styles.dirName }, child.name),
            h('span', { style: styles.sectionCount }, String(countTree(child))),
          ))
          if (open) rows.push(...renderFileTree(child, depth + 1, stateKey))
        }
        for (const item of node.files) {
          // Module trees are drawn relative to their module, so the row index is
          // keyed by the absolute path the hit carried.
          const at = fileIndexOf.get(typeof item.full === 'string' ? item.full : item.path)
          if (at !== undefined) rows.push(fileRowAt(fileResults[at], at, depth))
        }
        return rows
      }

      /** Every fold key the current trees have: module headers and directories. */
      function fileTreeKeys() {
        const keys = []
        for (const entry of fileTrees()) {
          if (entry.module) keys.push(entry.key)
          collectTreeKeys(entry.tree, entry.module ? entry.key : '', keys)
        }
        return keys
      }

      function collapseFileAll() {
        setFileExpanded(new Set())
      }

      function expandFileAll() {
        // Expanding a 5 000-path tree draws every leaf in one frame, which is a
        // visible stall. Ask first, with the real file count, and let the answer
        // decide — the same way IDEA warns before opening a huge node.
        if (fileResults.length > FILE_EXPAND_ASK) {
          setFileAsk({ files: fileResults.length })
          return
        }
        expandFileAllNow()
      }

      function expandFileAllNow() {
        setFileAsk(null)
        setFileExpanded(new Set(fileTreeKeys()))
      }

      const fileModeMenu = (event) => {
        open(event, [
          menuItem(`${fileMode === 'list' ? '● ' : '   '}${t('viewList')}`, () => { setFileMode('list') }),
          menuItem(`${fileMode === 'dir' ? '● ' : '   '}${t('viewDir')}`, () => { setFileMode('dir') }),
          menuItem(`${fileMode === 'module' ? '● ' : '   '}${t('viewModule')}`, () => { setFileMode('module') }),
        ])
      }

      const fileModeLabel = fileMode === 'dir' ? t('viewDir') : fileMode === 'module' ? t('viewModule') : t('viewList')

      function fileTreeRows() {
        const rows = []
        for (const entry of fileTrees()) {
          if (entry.module) {
            const open = fileExpanded.has(entry.key)
            rows.push(h('button', {
              key: entry.key,
              type: 'button',
              style: { ...styles.moduleRow },
              onClick: () => { toggleFileNode(entry.key) },
              title: entry.label,
              'aria-expanded': open,
            },
              h('span', { style: styles.chevron }, open ? '▾' : '▸'),
              h('span', { style: styles.moduleName }, entry.label),
              h('span', { style: styles.sectionCount }, String(entry.count)),
            ))
            if (open) rows.push(...renderFileTree(entry.tree, 1, entry.key))
          } else {
            rows.push(...renderFileTree(entry.tree, 0, ''))
          }
        }
        return rows
      }

      const filesEmpty = fileQuery.trim() === ''
        ? h('div', { style: styles.centered },
            h('span', { style: { color: LABEL_3, opacity: '0.9' } }, h(Icon, { name: 'file', size: 22 })),
            h('span', { style: styles.centeredTitle }, t('emptyFileTitle')),
            h('span', { style: styles.centeredText }, t('fileHint')),
          )
        : h('div', { style: styles.hint }, searching ? t('searching') : t('noFiles'))

      const filePages = Math.max(1, Math.ceil(fileTotal / filePageSize))
      const buildFilesView = () => h(React.Fragment, null,
        fileTruncated
          ? h('div', { style: styles.hint },
              h(Icon, { name: 'alert', size: 12 }),
              h('span', { style: { marginLeft: 4 } }, t('filesTruncatedHint')),
            )
          : null,
        h('div', { style: styles.toolRow },
          h('button', { type: 'button', style: styles.toolButton, onClick: fileModeMenu, title: t('groupBy') },
            `${t('groupBy')}: ${fileModeLabel} ▾`),
          h('span', { style: { flex: '1 1 auto' } }),
          fileMode === 'list'
            ? null
            : h(React.Fragment, null,
                h('button', { type: 'button', style: styles.toolButton, onClick: expandFileAll, title: t('expandAll') }, t('expandAll')),
                h('button', { type: 'button', style: styles.toolButton, onClick: collapseFileAll, title: t('collapseAll') }, t('collapseAll')),
              ),
        ),
        fileMode !== 'list' && filePathsTruncated
          ? h('div', { style: styles.hint },
              h(Icon, { name: 'alert', size: 12 }),
              h('span', { style: { marginLeft: 4 } },
                // Three different truths, so three different sentences: the tree
                // hit its own cap while filtering, the box is empty and the
                // workspace itself is bigger than one reply, or the file listing
                // stopped at its cap before the query ever ran.
                fileQuery.trim() === ''
                  ? fill(t('filesTreeWorkspaceCapped'), { rows: fileResults.length, total: fileTotal })
                  : fileResults.length >= fileTotal
                    // The cap lives in the file listing itself, so there is no
                    // visible cut to blame on the query — say what really
                    // happened instead of printing "the first N of N".
                    ? fill(t('filesTreeListingCapped'), { rows: fileResults.length })
                    : fill(t('filesTreeCapped'), { rows: fileResults.length, total: fileTotal })),
            )
          : null,
        h('div', { style: styles.splitRow },
          h('div', { style: styles.resultsCol },
            fileResults.length === 0
              ? filesEmpty
              : h('div', { style: styles.scroll, className: SCROLL_CLASS },
                  h('div', { style: styles.list }, ...(fileMode === 'list' ? fileResultRows : fileTreeRows())),
                ),
          ),
          h('div', { style: styles.previewCol },
            PreviewPane({ t, preview: filePreview, busy: filePreviewBusy, onOpen: () => { openFileHit(fileResults[fileActive]) } }),
          ),
        ),
        // The tree shows every match at once, so a pager would page a list that is
        // already complete and cut directories apart.
        fileMode === 'list' ? pagerBar(filePage, filePages, fileTotal, setFilePage, filePageSize, chooseFilePageSize) : null,
      )

      // ----- recent view -------------------------------------------------
      const recentRows = recentShown.map((entry, at) => {
        const parts = splitPath(entry.file)
        const active = at === recentActive
        return h('button', {
          key: entry.file,
          type: 'button',
          style: { ...styles.row, ...(active ? styles.rowActive : null) },
          title: entry.fqcn === '' ? entry.file : entry.fqcn,
          onClick: () => { setRecentActive(at) },
          onDoubleClick: () => { openRecent(entry) },
          onContextMenu: (event) => {
            open(event, [
              menuItem(t('openInTab'), () => { openRecent(entry) }),
              menuItem(t('copyPath'), () => { copyEntry(entry.file, t('copyPath')) }),
            ])
          },
        },
          fileTypeTile(parts.name),
          h('span', { style: styles.fileText },
            h('span', { style: styles.fileName }, parts.name === '' ? entry.fqcn : parts.name),
            h('span', { style: styles.fileDir }, parts.dir === '' ? `:${entry.line}` : `${parts.dir}:${entry.line}`),
          ),
        )
      })

      const recentEmpty = recentQuery.trim() === ''
        ? h('div', { style: styles.centered },
            h('span', { style: { color: LABEL_3, opacity: '0.9' } }, h(Icon, { name: 'clock', size: 22 })),
            h('span', { style: styles.centeredTitle }, t('emptyRecentTitle')),
            h('span', { style: styles.centeredText }, t('recentHint')),
          )
        : h('div', { style: styles.hint }, recentBusy ? t('recentBusy') : t('noRecent'))

      const buildRecentView = () => h(React.Fragment, null,
        h('div', { style: styles.splitRow },
          h('div', { style: styles.resultsCol },
            recentShown.length === 0
              ? recentEmpty
              : h('div', { style: styles.scroll, className: SCROLL_CLASS }, h('div', { style: styles.list }, ...recentRows)),
          ),
          h('div', { style: styles.previewCol },
            PreviewPane({ t, preview: recentPreview, busy: recentPreviewBusy, onOpen: () => { openRecent(recentShown[recentActive]) } }),
          ),
        ),
      )

      // ----- text search ("find in path") --------------------------------
      // Matches are grouped by file, the way IDEA's Find in Path lists them; the
      // keyboard walks the flattened list so ↑/↓ crosses file boundaries.
      const renderTextRow = (match, at) => {
        const active = at === textActive
        return h('button', {
          key: `text:${match.file}:${match.line}:${match.column}`,
          type: 'button',
          style: { ...styles.row, ...(active ? styles.rowActive : null) },
          title: `${match.file}:${match.line}:${match.column}`,
          onClick: () => { setTextActive(at) },
          onDoubleClick: () => { setTextActive(at); openTextMatch(match) },
          onContextMenu: (event) => {
            open(event, [
              menuItem(t('openInTab'), () => { openTextMatch(match) }),
              menuItem(t('copyPath'), () => { copyEntry(`${match.file}:${match.line}`, t('copyPath')) }),
            ])
          },
        },
          h('span', { style: { ...styles.previewNumber, flex: '0 0 auto', minWidth: '38px' } }, String(match.line)),
          h('span', { style: styles.textMatch }, match.text),
        )
      }

      const textRows = []
      for (const group of textGroups) {
        const parts = splitPath(group.file)
        textRows.push(h('div', { key: `text:group:${group.file}`, style: styles.section },
          h('span', { style: styles.sectionTitle, title: group.file }, `${parts.name}`),
          h('span', { style: styles.sectionCount }, String(group.rows.length)),
        ))
        for (const row of group.rows) textRows.push(renderTextRow(row.match, row.at))
      }

      const textNotice = () => {
        if (textReply === null) return null
        if (textReply.capped === true) {
          // No total in this line: the number on screen is the merged list, and a
          // continuation legitimately grows it past the per-page cap.
          return h('div', { style: styles.hint }, t('textCapped'))
        }
        if ((Number(textReply.fileCapped) || 0) > 0) {
          // A file with more hits than one page keeps is still on screen with what
          // it has; saying so keeps "the list is complete" honest.
          return h('div', { style: styles.hint }, fill(t('textFileCapped'), { files: textReply.fileCapped }))
        }
        if (textReply.partial === true) {
          return h('div', { style: styles.hint }, fill(t('textPartial'), { files: textReply.files ?? 0 }))
        }
        return null
      }

      /**
       * How much of the workspace the scan actually read, and a way to read the
       * rest. Without this the panel answered "no matching text" for a request
       * that never looked at 70 % of a monorepo's files.
       */
      const textScanState = () => {
        const data = textReply
        if (data === null) return null
        const scanned = Number(data.files) || 0
        const total = Number(data.totalFiles) || scanned
        const more = data.next !== null && data.next !== undefined
        // The host refreshed its file list between two pages, so a file added above
        // the cursor is behind every position the cursor knows: the union of the
        // pages is not the workspace, and saying "finished" here is the very lie
        // this change exists to remove. Only a fresh scan can close it.
        const moved = data.listingMoved === true
        // A listing that hit its own cap is not "the whole workspace" either, so it
        // keeps the strip even when this page itself finished.
        const cappedListing = data.truncatedFiles === true
        if (!more && !moved && !cappedListing) return null
        // A listing that hit its own cap has no real total either: "N / 400 000"
        // would claim the workspace ends at the cap, so report what was read only.
        // Disabled while a page is in flight or a fresh scan is running: the cursor
        // on screen may already belong to the previous query.
        const waiting = textMore || textBusy
        const label = moved
          ? fill(t('textCoverageMoved'), { files: scanned })
          : cappedListing
            ? fill(t('textCoverageCapped'), { files: scanned })
            : fill(t('textCoverageCount'), { files: scanned, total })
        return h('div', { style: styles.textCoverage, 'data-idea-text-coverage': '1' },
          h('span', { 'data-idea-text-count': String(scanned) }, label),
          h('button', {
            type: 'button',
            style: { ...styles.kindChip, opacity: waiting ? '0.6' : '1' },
            disabled: waiting,
            title: more ? t('textMore') : t('textRescan'),
            onClick: more ? searchMoreText : restartText,
          }, textMore ? t('textMoreBusy') : more ? t('textMore') : t('textRescan')),
        )
      }

      const textEmpty = textQuery.trim() === ''
        ? h('div', { style: styles.centered },
            h('span', { style: { color: LABEL_3, opacity: '0.9' } }, h(Icon, { name: 'search', size: 22 })),
            h('span', { style: styles.centeredTitle }, t('textEmptyTitle')),
            h('span', { style: styles.centeredText }, t('textHint')),
          )
        : h('div', { style: styles.hint },
            textBusy
              ? t('textSearching')
              : textReply === null
                // No answer at all: the scan failed (the footer carries the error),
                // so the empty state must not report a negative result it never got.
                ? (error !== '' ? t('textFailed') : t('textNoResults'))
                : textReply.partial === true || textReply.listingMoved === true || (textReply.next !== null && textReply.next !== undefined)
                  ? t('textNotFoundPartial')
                  : t('textNoResults'),
            textScanState(),
          )

      const buildTextView = () => h(React.Fragment, null,
        h('div', { style: styles.splitRow },
          h('div', { style: styles.resultsCol },
            textFlat.length === 0
              ? textEmpty
              : h('div', { style: styles.scroll, className: SCROLL_CLASS }, h('div', { style: styles.list }, textScanState(), textNotice(), ...textRows)),
          ),
          h('div', { style: styles.previewCol },
            PreviewPane({ t, preview: textPreview, busy: textPreviewBusy, onOpen: () => { openTextMatch(textFlat[textActive]) } }),
          ),
        ),
      )

      // ----- search everywhere -------------------------------------------
      /** One merged row; the kind decides the icon and what opening it means. */
      const renderEverywhereRow = (row, at) => {
        const entry = row.entry
        const active = at === everywhereActive
        const base = { ...styles.row, ...(active ? styles.rowActive : null) }
        const parts = splitPath(entry.file)
        if (row.type === 'file') {
          return h('button', {
            key: `everywhere:file:${entry.file}`,
            type: 'button',
            style: base,
            title: entry.file,
            onClick: () => { setEverywhereActive(at) },
            onDoubleClick: () => { setEverywhereActive(at); openFileHit(entry) },
            onContextMenu: (event) => {
              open(event, [
                menuItem(t('openInTab'), () => { openFileHit(entry) }),
                menuItem(t('copyPath'), () => { copyEntry(entry.file, t('copyPath')) }),
              ])
            },
          },
            fileTypeTile(parts.name),
            h('span', { style: styles.fileText },
              h('span', { style: styles.fileName }, parts.name),
              h('span', { style: styles.fileDir }, parts.dir),
            ),
          )
        }
        const colors = TONES[kindTone(entry.kind)]
        const container = containerOf(entry)
        return h('button', {
          key: `everywhere:${row.type}:${entry.file}:${entry.line}:${entry.fqcn ?? ''}`,
          type: 'button',
          style: base,
          title: locationOf(entry),
          onClick: () => { setEverywhereActive(at) },
          onDoubleClick: () => { setEverywhereActive(at); openEntry(entry) },
          onContextMenu: (event) => {
            open(event, [
              menuItem(t('openInTab'), () => { openEntry(entry) }),
              menuItem(t('hierarchyAction'), () => { showHierarchy(entry) }),
              menuItem(t('copyFqcn'), () => { copyEntry(entry.fqcn, t('copyFqcn')) }),
              menuItem(t('copyPath'), () => { copyEntry(entry.file, t('copyPath')) }),
            ])
          },
        },
          row.type === 'class'
            ? h('span', { style: { ...styles.badge, color: colors.fg, background: colors.bg, borderColor: colors.border } }, kindLetter(entry.kind))
            : fileTypeTile(parts.name),
          h('span', { style: styles.fileText },
            h('span', { style: styles.fileName }, entry.name === '' || entry.name === undefined ? parts.name : entry.name),
            h('span', { style: styles.fileDir }, container === '' ? parts.dir : container),
          ),
          h('span', { style: { ...styles.fileDir, flex: '0 0 auto', maxWidth: '34%' } }, `${parts.dir}${parts.name}:${entry.line}`),
        )
      }

      const everywhereRows = []
      let everywhereAt = 0
      for (const group of everywhereGroups) {
        everywhereRows.push(h('div', { key: `everywhere:group:${group.key}`, style: styles.section },
          h('span', { style: styles.sectionTitle }, t(group.title)),
          h('span', { style: styles.sectionCount }, String(group.rows.length)),
        ))
        for (const row of group.rows) {
          everywhereRows.push(renderEverywhereRow(row, everywhereAt))
          everywhereAt += 1
        }
      }

      const everywhereEmpty = everywhereQuery.trim() === ''
        ? h('div', { style: styles.centered },
            h('span', { style: { color: LABEL_3, opacity: '0.9' } }, h(Icon, { name: 'clock', size: 22 })),
            h('span', { style: styles.centeredTitle }, t('emptyRecentTitle')),
            h('span', { style: styles.centeredText }, t('everywhereHint')),
          )
        : h('div', { style: styles.hint }, everywhereBusy ? t('searching') : t('noResults'))

      const buildEverywhereView = () => h(React.Fragment, null,
        h('div', { style: styles.splitRow },
          h('div', { style: styles.resultsCol },
            everywhereGroups.length === 0
              ? everywhereEmpty
              : h('div', { style: styles.scroll, className: SCROLL_CLASS }, h('div', { style: styles.list }, ...everywhereRows)),
          ),
          h('div', { style: styles.previewCol },
            PreviewPane({ t, preview: everywherePreview, busy: everywherePreviewBusy, onOpen: () => { openEverywhereRow(everywhereFlat[everywhereActive]) } }),
          ),
        ),
      )

      // ----- git view ----------------------------------------------------
      const groups = repo !== null && repo.isRepo
        ? [
            { key: 'staged', title: t('staged'), items: repo.changes.filter((change) => change.staged) },
            { key: 'unstaged', title: t('unstaged'), items: repo.changes.filter((change) => !change.staged) },
          ]
        : []

      const changeRow = (change, depth = 0) => {
        const tone = changeTone(changeCode(change))
        const colors = TONES[tone]
        const parts = splitPath(change.path)
        const active = selected === change.path
        return h('button', {
          key: `${change.path}:${change.staged}`,
          type: 'button',
          style: { ...styles.row, ...(active ? styles.rowActive : null), ...(depth > 0 ? { paddingLeft: 10 + depth * 12 } : null) },
          onClick: () => { void loadDiff(change) },
          title: `${describe(change.change, t)} · ${change.path}`,
          onDoubleClick: () => { openChangedFile(change) },
          onContextMenu: (event) => {
            open(event, [
              menuItem(t('openFile'), () => { openChangedFile(change) }),
              menuItem(t('showDiff'), () => { void loadDiff(change) }),
              menuItem(t('copyPath'), () => { copyEntry(change.path, t('copyPath')) }),
            ])
          },
        },
          fileTypeTile(parts.name),
          h('span', { style: styles.fileText },
            h('span', { style: styles.fileName }, parts.name),
            parts.dir === '' ? null : h('span', { style: styles.fileDir }, parts.dir),
          ),
          h('span', { style: { ...styles.changeLetter, color: colors.fg } }, changeCode(change)),
          change.staged
            ? h('span', { style: { ...styles.stagedDot, background: 'var(--dsw-alias-state-success-primary, #3fb950)' }, title: t('staged') })
            : null,
          h('span', {
            role: 'button',
            tabIndex: 0,
            style: styles.rowOpen,
            title: t('openFile'),
            'aria-label': t('openFile'),
            onClick: (event) => { event.stopPropagation(); openChangedFile(change) },
            onKeyDown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              event.stopPropagation()
              openChangedFile(change)
            },
          }, h(Icon, { name: 'arrow', size: 11 })),
        )
      }

      const diffRowsList = diffRows(diff)
      const stats = diffStats(diffRowsList)

      const diffCard = selected === ''
        ? null
        : h('div', { style: styles.diffCard },
            h('div', { style: styles.cardHeader },
              fileTypeTile(splitPath(selected).name),
              h('span', { style: styles.cardTitle }, selected),
              stats.added > 0 ? tonePill('success', `+${stats.added}`) : null,
              stats.removed > 0 ? tonePill('error', `−${stats.removed}`) : null,
            ),
            diffBusy
              ? h('div', { style: styles.hint }, t('loadingDiff'))
              : diff === ''
                ? h('div', { style: styles.hint }, diffNote === '' ? t('emptyDiff') : diffNote)
                : h('div', { style: styles.diffBody, className: SCROLL_CLASS },
                    ...diffRowsList.map((row, at) => h('div', {
                      key: at,
                      style: { ...styles.diffLine, ...diffLineStyle(row.kind) },
                    },
                      h('span', { style: styles.diffGutter }, row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''),
                      h('span', null, row.text),
                    )),
                  ),
          )

      const repoSummary = repo === null
        ? h('div', { style: styles.hint }, busy ? t('loadingGit') : '')
        : h('div', { style: styles.repoCard },
            h('div', { style: styles.branchRow },
              h('span', { style: { color: LABEL_3, display: 'inline-flex' } }, h(Icon, { name: 'branch', size: 13 })),
              h('span', { style: styles.branchName }, repo.branch || 'HEAD'),
              repo.upstream ? h('span', { style: styles.upstream }, `→ ${repo.upstream}`) : null,
              h('span', { style: { flex: '1 1 auto' } }),
              repo.ahead ? tonePill('brand', `↑${repo.ahead}`, `ahead ${repo.ahead}`) : null,
              repo.behind ? tonePill('warn', `↓${repo.behind}`, `behind ${repo.behind}`) : null,
            ),
            repo.changes.length === 0
              ? h('div', { style: styles.cleanRow },
                  h('span', { style: { color: 'var(--dsw-alias-state-success-primary, #3fb950)', display: 'inline-flex' } }, h(Icon, { name: 'check', size: 13 })),
                  t('clean'),
                )
              : h('div', { style: styles.cleanRow },
                  h('span', null, t('changes').replace('{count}', String(repo.changes.length))),
                ),
          )

      // IDEA style grouping: a directory tree inside each state group, and the
      // same tree inside each Maven/Gradle module when "module" is selected.
      function toggleNode(key) {
        setCollapsed((previous) => {
          const next = new Set(previous)
          if (next.has(key)) next.delete(key)
          else next.add(key)
          return next
        })
      }

      function countTree(node) {
        let total = node.files.length
        for (const child of node.dirs.values()) total += countTree(child)
        return total
      }

      /**
       * Collapse a directory chain that has no files and one child directory
       * into a single row — IDEA's "compact middle packages". Without it a Java
       * path eats the whole width before the class name appears.
       */
      function compactTree(node, name = '') {
        let label = name
        let current = node
        while (current.files.length === 0 && current.dirs.size === 1) {
          const only = [...current.dirs.entries()][0]
          label = label === '' ? only[0] : `${label}/${only[0]}`
          current = only[1]
        }
        const dirs = new Map()
        for (const [childName, child] of current.dirs) dirs.set(childName, compactTree(child, childName))
        return { name: label, files: current.files, dirs }
      }

      /**
       * Compact every real directory, but never merge the tree root into its
       * only child: the root row is not rendered, so its name must stay empty
       * for the child to keep its own row.
       */
      function compactRoot(node) {
        const dirs = new Map()
        for (const [childName, child] of node.dirs) dirs.set(childName, compactTree(child, childName))
        return { name: '', files: node.files, dirs }
      }

      function renderTree(node, depth, keyBase) {
        const rows = []
        for (const key of [...node.dirs.keys()].sort((left, right) => left.localeCompare(right))) {
          const child = node.dirs.get(key)
          const stateKey = keyBase === '' ? child.name : `${keyBase}|${child.name}`
          const open = !collapsed.has(stateKey)
          rows.push(h('button', {
            key: `d:${stateKey}`,
            type: 'button',
            style: { ...styles.dirRow, paddingLeft: 8 + depth * 12 },
            onClick: () => toggleNode(stateKey),
            title: child.name,
            'aria-expanded': open,
          },
            h('span', { style: styles.chevron }, open ? '▾' : '▸'),
            h('span', { style: { color: LABEL_3, display: 'inline-flex' } }, h(Icon, { name: 'folder', size: 12 })),
            h('span', { style: styles.dirName }, child.name),
            h('span', { style: styles.sectionCount }, String(countTree(child))),
          ))
          if (open) rows.push(...renderTree(child, depth + 1, stateKey))
        }
        for (const change of node.files) rows.push(changeRow(change, depth))
        return rows
      }

      /** Every fold state of one tree, so "collapse all" can close all of them. */
      function collectTreeKeys(node, keyBase, out) {
        for (const [key, child] of node.dirs) {
          const stateKey = keyBase === '' ? child.name : `${keyBase}|${child.name}`
          out.push(stateKey)
          collectTreeKeys(child, stateKey, out)
        }
      }

      // Longest module directory wins, so a nested module is not swallowed by
      // the repository root entry.
      const moduleOf = (path) => {
        const sorted = [...modules].sort((left, right) => right.dir.length - left.dir.length)
        for (const module of sorted) {
          if (module.dir === '') return ''
          if (path === module.dir || path.startsWith(`${module.dir}/`)) return module.dir
        }
        return ''
      }

      /** The trees behind one state group, under the grouping in effect. */
      function treesOf(group) {
        if (gitMode === 'module') {
          const ordered = [...modules].sort((left, right) => (left.dir === '' ? -1 : right.dir === '' ? 1 : left.dir.localeCompare(right.dir)))
          return ordered.flatMap((module) => {
            const items = group.items.filter((change) => moduleOf(change.path) === module.dir)
            if (items.length === 0) return []
            return [{
              key: `m:${module.dir}`,
              label: module.dir === '' ? t('repoRoot') : module.name,
              count: items.length,
              module: true,
              tree: compactRoot(buildChangeTree(items)),
            }]
          })
        }
        return [{ key: '', label: '', count: 0, module: false, tree: compactRoot(buildChangeTree(group.items)) }]
      }

      function groupRows(group) {
        if (gitMode === 'list') return h('div', { style: styles.list }, ...group.items.map((change) => changeRow(change)))
        const rows = []
        for (const entry of treesOf(group)) {
          if (entry.module) {
            const open = !collapsed.has(entry.key)
            rows.push(h('button', {
              key: entry.key,
              type: 'button',
              style: { ...styles.moduleRow },
              onClick: () => toggleNode(entry.key),
              title: entry.label,
              'aria-expanded': open,
            },
              h('span', { style: styles.chevron }, open ? '▾' : '▸'),
              h('span', { style: styles.moduleName }, entry.label),
              h('span', { style: styles.sectionCount }, String(entry.count)),
            ))
            if (open) rows.push(...renderTree(entry.tree, 1, entry.key))
          } else {
            rows.push(...renderTree(entry.tree, 0, ''))
          }
        }
        return h('div', { style: styles.list }, ...rows)
      }

      /** Open or close every directory of every group at once. */
      function toggleAll(collapse) {
        if (!collapse) {
          setCollapsed(new Set())
          return
        }
        const keys = []
        for (const group of groups) {
          for (const entry of treesOf(group)) {
            if (entry.module) keys.push(entry.key)
            collectTreeKeys(entry.tree, entry.module ? entry.key : '', keys)
          }
        }
        setCollapsed(new Set(keys))
      }

      const groupButton = (event) => {
        open(event, [
          menuItem(`${gitMode === 'list' ? '● ' : '   '}${t('viewList')}`, () => setGitMode('list')),
          menuItem(`${gitMode === 'dir' ? '● ' : '   '}${t('viewDir')}`, () => setGitMode('dir')),
          menuItem(`${gitMode === 'module' ? '● ' : '   '}${t('viewModule')}`, () => setGitMode('module')),
        ])
      }

      const groupLabel = gitMode === 'list' ? t('viewList') : gitMode === 'dir' ? t('viewDir') : t('viewModule')

      const gitTools = h('div', { style: styles.toolRow },
        h('button', { type: 'button', style: styles.toolButton, onClick: groupButton, title: t('groupBy') },
          `${t('groupBy')}: ${groupLabel} ▾`),
        h('span', { style: { flex: '1 1 auto' } }),
        gitMode === 'list'
          ? null
          : h(React.Fragment, null,
              h('button', { type: 'button', style: styles.toolButton, onClick: () => { toggleAll(false) }, title: t('expandAll') }, t('expandAll')),
              h('button', { type: 'button', style: styles.toolButton, onClick: () => { toggleAll(true) }, title: t('collapseAll') }, t('collapseAll')),
            ),
      )

      const gitList = repo !== null && repo.isRepo
        ? groups.every((group) => group.items.length === 0)
          ? h('div', { style: styles.centered },
              h('span', { style: { color: 'var(--dsw-alias-state-success-primary, #3fb950)', display: 'inline-flex' } }, h(Icon, { name: 'check', size: 22 })),
              h('span', { style: styles.centeredTitle }, t('cleanTitle')),
              h('span', { style: styles.centeredText }, t('cleanText')),
            )
          : h('div', { style: styles.scroll, className: SCROLL_CLASS },
              ...groups.filter((group) => group.items.length > 0).flatMap((group) => [
                h('div', { key: `h:${group.key}`, style: styles.section },
                  h('span', { style: styles.sectionTitle }, group.title),
                  h('span', { style: styles.sectionCount }, String(group.items.length)),
                ),
                h('div', { key: `l:${group.key}` }, groupRows(group)),
              ]),
            )
        : h('div', { style: styles.centered },
            h('span', { style: { color: LABEL_3, display: 'inline-flex' } }, h(Icon, { name: 'folder', size: 22 })),
            h('span', { style: styles.centeredTitle }, t('notRepoTitle')),
            h('span', { style: styles.centeredText }, t('notRepoText')),
          )

      const buildGitView = () => h(React.Fragment, null,
        repoSummary,
        repo !== null && repo.isRepo ? gitTools : null,
        gitList,
        diffCard,
      )

      const footer = h('div', { style: styles.footer },
        h('span', {
          style: {
            ...styles.dot,
            background: connected === false
              ? 'var(--dsw-alias-state-error-primary, #f85149)'
              : connected === null
                ? LABEL_3
                : 'var(--dsw-alias-state-success-primary, #3fb950)',
          },
        }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
          error !== ''
            ? error
            : view === 'git'
              ? (root === '' ? t('usingSessionRoot') : root)
              : connected === null
                ? t('connecting')
                : t('connected')),
      )

      // An install that is missing git, the parser or a host service should say so
      // once, in the language of the UI, instead of looking broken later.
      const envBanner = (() => {
        if (env === null || envHidden) return null
        const issues = Array.isArray(env.checks) ? env.checks.filter((check) => check.status !== 'ok') : []
        if (issues.length === 0) return null
        const rows = issues.map((check) => {
          const text = fill(t(`env_${check.id}`), check.data || {})
          const failed = check.status === 'fail'
          return h('div', { key: check.id, style: styles.envRow },
            h('span', {
              style: {
                ...styles.envDot,
                background: failed ? 'var(--dsw-alias-state-error-primary, #f85149)' : 'var(--dsw-alias-state-warn-primary, #e3b341)',
              },
            }),
            h('span', { style: styles.envText },
              text,
              check.fix === undefined
                ? null
                : h('span', { style: styles.envFix }, ` · ${t('envFix')} ${check.fix}`),
            ),
          )
        })
        return h('div', { style: styles.envCard, 'data-idea-env': '1' },
          h('div', { style: styles.envHead },
            h('span', { style: styles.envTitle }, t('envTitle')),
            h('button', {
              type: 'button',
              style: styles.envClose,
              title: t('envDismiss'),
              onClick: () => { setEnvHidden(true) },
            }, '✕'),
          ),
          rows,
        )
      })()

      // A thrown slot render is swallowed by the framework, which would leave the
      // pane blank. Catch it here instead and say what went wrong on screen.
      const viewBody = (() => {
        try {
          return view === 'git'
            ? buildGitView()
            : view === 'files'
              ? buildFilesView()
              : view === 'recent'
                ? buildRecentView()
                : view === 'everywhere'
                  ? buildEverywhereView()
                  : view === 'text'
                    ? buildTextView()
                    : buildSearchView()
        } catch (failure) {
          const message = String(failure && failure.message ? failure.message : failure)
          report(`${view} view`, failure)
          return h('div', { style: styles.centered },
            h('span', { style: { color: 'var(--dsw-alias-state-error-primary, #f85149)', display: 'inline-flex' } }, h(Icon, { name: 'alert', size: 22 })),
            h('span', { style: styles.centeredTitle }, t('viewFailed')),
            h('span', { style: styles.centeredText }, message),
          )
        }
      })()

      // The "show implementations" picker: a small filter card over the panel, so
      // the user narrows the candidates before any tab opens (IDEA does the same
      // for Go To Implementation). Nothing renders until a row is chosen.
      const pickerCard = (() => {
        if (picker === null) return null
        const rows = pickerShown
        return h('div', {
          style: styles.pickerWrap,
          'data-idea-picker': '1',
          onMouseDown: (event) => { if (event.target === event.currentTarget) closePicker() },
        },
        h('div', { style: styles.picker, role: 'dialog', 'aria-label': t('hierarchyAction') },
          h('div', { style: styles.pickerHead },
            h('span', { style: styles.pickerTitle }, `${t('hierarchyAction')} · ${picker.subject.name || picker.subject.fqcn}`),
            h('button', {
              style: styles.iconButton,
              title: t('close'),
              'aria-label': t('close'),
              onClick: closePicker,
            }, h(Icon, { name: 'close', size: 12 })),
          ),
          h('input', {
            ref: pickerRef,
            style: styles.pickerInput,
            value: picker.query,
            placeholder: t('pickerPlaceholder'),
            'aria-label': t('pickerPlaceholder'),
            onChange: (event) => setPicker((current) => current === null ? current : { ...current, query: event.target.value, active: 0 }),
            onKeyDown: onPickerKey,
          }),
          rows.length === 0
            ? h('div', { style: styles.pickerEmpty }, t('pickerEmpty'))
            : h('div', { style: styles.pickerList }, rows.map((item, at) => {
              const colors = TONES[kindTone(item.kind)]
              const container = containerOf(item)
              return h('button', {
                key: `pick:${at}:${item.fqcn || item.name || ''}`,
                type: 'button',
                style: at === picker.active ? { ...styles.pickerRow, ...styles.pickerRowActive } : styles.pickerRow,
                title: `${item.name || ''} · ${item.fqcn || ''}`,
                onMouseEnter: () => setPicker((current) => current === null ? current : { ...current, active: at }),
                // One click highlights, a second (or a double click) opens: the
                // card's whole point is to look before jumping.
                onClick: () => {
                  if (picker.active === at) openPickerItem(item)
                  else setPicker((current) => current === null ? current : { ...current, active: at })
                },
                onDoubleClick: () => { openPickerItem(item) },
                onContextMenu: (event) => {
                  open(event, [
                    menuItem(t('openInTab'), () => { openPickerItem(item) }),
                    menuItem(t('hierarchyAction'), () => { showPickerHierarchy(item) }),
                    menuItem(t('copyFqcn'), () => { copyEntry(item.fqcn, t('copyFqcn')) }),
                  ])
                },
              },
                h('span', { style: { ...styles.badge, color: colors.fg, background: colors.bg, borderColor: colors.border } }, kindLetter(item.kind)),
                h('span', { style: { ...styles.fileText, flex: '1 1 auto', minWidth: 0 } },
                  h('span', { style: styles.fileName }, item.name || item.fqcn || ''),
                  h('span', { style: styles.fileDir }, container === '' ? (item.file || '') : container),
                ),
              )
            })),
          h('div', { style: styles.pickerHint }, t('pickerHint')),
        ))
      })()

      // "Expand all" on a big tree asks before drawing thousands of rows in one
      // frame; the answer is the only thing that unfolds it, so a misclick costs
      // nothing.
      const fileAskCard = fileAsk === null ? null : h('div', {
        style: styles.pickerWrap,
        'data-idea-expand-ask': '1',
        onMouseDown: (event) => { if (event.target === event.currentTarget) setFileAsk(null) },
      },
        h('div', { style: styles.picker, role: 'dialog', 'aria-label': t('filesExpandAskTitle') },
          h('div', { style: styles.pickerHead },
            h('span', { style: styles.pickerTitle }, t('filesExpandAskTitle')),
            h('button', {
              style: styles.iconButton,
              title: t('close'),
              'aria-label': t('close'),
              onClick: () => { setFileAsk(null) },
            }, h(Icon, { name: 'close', size: 12 })),
          ),
          h('div', { style: styles.pickerHint }, fill(t('filesExpandAsk'), { files: fileAsk.files })),
          h('div', { style: styles.fileAskRow },
            h('button', { type: 'button', style: styles.toolButton, onClick: expandFileAllNow }, t('filesExpandYes')),
            h('button', { type: 'button', style: styles.toolButton, onClick: () => { setFileAsk(null) } }, t('filesExpandNo')),
          ),
        ))

      return h('div', { style: styles.root },
        headerBar,
        envBanner,
        inputRow,
        textOptions,
        viewBody,
        footer,
        ContextMenu({ menu, close }),
        pickerCard,
        fileAskCard,
        toast !== '' ? h('div', { style: styles.toast }, toast) : null,
      )
    }

    /** The single-letter code of a porcelain change (`?` for untracked). */
    function changeCode(change) {
      const text = String(change.change || '')
      if (change.untracked) return '?'
      if (change.conflicted) return 'U'
      return text.trim().charAt(0) || '?'
    }

    /** How many in-file matches the find bar will track before giving up. */
    const FIND_MAX_MATCHES = 500

    /**
     * Every occurrence of `query` in `lines`, flattened into one navigable list:
     * `[{ line, start, end }]`. Case-insensitive, like Ctrl+F.
     * @param {Array<{ number: number, text: string }>} lines
     * @param {string} query
     */
    function findHits(lines, query) {
      const needle = query.toLowerCase()
      if (needle === '' || !Array.isArray(lines)) return []
      const hits = []
      for (const row of lines) {
        const hay = String(row.text ?? '')
        const lower = hay.toLowerCase()
        let at = lower.indexOf(needle)
        while (at !== -1) {
          hits.push({ line: row.number, start: at, end: at + needle.length })
          if (hits.length >= FIND_MAX_MATCHES) return hits
          at = lower.indexOf(needle, at + needle.length)
        }
      }
      return hits
    }

    /** One line rendered with its matches wrapped in `mark`. */
    function highlightLine(text, ranges, active) {
      if (!Array.isArray(ranges) || ranges.length === 0) return text
      const parts = []
      let at = 0
      for (const range of ranges) {
        if (range.start > at) parts.push(text.slice(at, range.start))
        const isActive = active !== null && active !== undefined && active.start === range.start
        parts.push(h('mark', {
          key: `${String(range.start)}-${String(range.end)}`,
          style: isActive ? styles.findMarkActive : styles.findMark,
        }, text.slice(range.start, range.end)))
        at = range.end
      }
      if (at < text.length) parts.push(text.slice(at))
      return parts
    }

    /**
     * The `idea-file` tab body: one whole source file, read-only, scrolled to the
     * declaration that opened it.
     */
    function FileView(props) {
      const t = props && typeof props.t === 'function' ? props.t : (key) => key
      // The tab record may not be committed on the very first render; a throw here
      // would blank the whole pane, so fall back to the remembered target.
      let info = null
      try {
        info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      } catch (cause) {
        report('file tab info', cause)
      }
      const navigation = info && info.tab && info.tab.navigation ? info.tab.navigation : null
      const params = (navigation && navigation.params) || {}
      const revision = navigation !== null ? navigation.revision : 0
      const payload = filePayloadOf(params)
      const file = payload !== null && typeof payload.file === 'string' ? payload.file : ''
      const line = payload !== null && Number.isInteger(payload.line) ? payload.line : 0
      const className = payload !== null && typeof payload.className === 'string' ? payload.className : ''
      const fqcn = payload !== null && typeof payload.fqcn === 'string' ? payload.fqcn : ''
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [loading, setLoading] = React.useState(false)
      const [nonce, setNonce] = React.useState(0)
      const hitRef = React.useRef(null)
      const { menu, open, close } = useContextMenu()
      const { toast, show } = useToast()
      // In-file find (Ctrl+F), IDEA style: every match highlighted, the active
      // one stronger, matching line numbers marked in the gutter.
      const [findOpen, setFindOpen] = React.useState(false)
      const [findQuery, setFindQuery] = React.useState('')
      const [activeIndex, setActiveIndex] = React.useState(0)
      const findRef = React.useRef(null)
      const activeRowRef = React.useRef(null)
      const infoRef = React.useRef(info)
      infoRef.current = info
      const hits = React.useMemo(
        () => (data === null ? [] : findHits(data.lines, findQuery)),
        [data, findQuery],
      )
      const hitsByLine = React.useMemo(() => {
        const map = new Map()
        for (const hit of hits) {
          const list = map.get(hit.line)
          if (list === undefined) map.set(hit.line, [hit])
          else list.push(hit)
        }
        return map
      }, [hits])
      const activeHit = hits.length === 0 ? null : hits[Math.min(activeIndex, hits.length - 1)]
      const activeRow = activeHit === null ? -1 : activeHit.line

      // Ctrl+F opens the find bar, Escape closes it, Enter walks the matches.
      React.useEffect(() => {
        if (data === null) return undefined
        function onKeyDown(event) {
          const current = infoRef.current
          const visible = current === null || current.tab === undefined || current.tab.visible !== false
          if (!visible) return
          const key = event.key
          if ((event.ctrlKey || event.metaKey) && (key === 'f' || key === 'F')) {
            event.preventDefault()
            event.stopPropagation()
            setFindOpen(true)
            setTimeout(() => {
              const node = findRef.current
              if (node !== null && typeof node.focus === 'function') {
                node.focus()
                if (typeof node.select === 'function') node.select()
              }
            }, 0)
            return
          }
          if (key === 'Escape' && findOpen) {
            setFindOpen(false)
            setFindQuery('')
            setActiveIndex(0)
            return
          }
          if (key === 'Enter' && findOpen && hits.length > 0) {
            event.preventDefault()
            const step = event.shiftKey ? -1 : 1
            setActiveIndex((index) => (index + step + hits.length) % hits.length)
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [data, findOpen, hits.length])

      // A new query starts at its first match.
      React.useEffect(() => { setActiveIndex(0) }, [findQuery, data === null])
      // Bring the active match into view.
      React.useEffect(() => {
        const node = activeRowRef.current
        if (node !== null && typeof node.scrollIntoView === 'function') {
          node.scrollIntoView({ block: 'center' })
        }
      }, [activeIndex, findQuery])

      React.useEffect(() => {
        if (file === '') return undefined
        let alive = true
        setLoading(true)
        setError('')
        const body = { file, line, root: payload?.root ?? '', sessionId: payload?.sessionId }
        post('/index/file', body)
          .then((next) => {
            if (!alive) return
            setData(next)
          })
          .catch((cause) => {
            if (!alive) return
            setError(String(cause.message || cause))
          })
          .finally(() => { if (alive) setLoading(false) })
        return () => { alive = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [file, line, revision, nonce])

      const hit = data !== null && Number.isInteger(data.line) ? data.line : line
      React.useEffect(() => {
        const node = hitRef.current
        if (node && typeof node.scrollIntoView === 'function') {
          // The pane animates in; scroll once it has its height.
          setTimeout(() => node.scrollIntoView({ block: 'center' }), 60)
        }
      }, [data])

      /** Copy `text` and confirm it in the toast line. */
      function copy(text, label) {
        if (typeof text !== 'string' || text === '') return
        void copyText(text).then((copied) => {
          show(copied ? `${label} ✓` : `${label} ✗`)
        })
      }

      /** The class-menu entries: the name, the qualified name, the path. */
      function classItems() {
        const items = [menuItem(t('copyClass'), () => { copy(className, t('copyClass')) })]
        if (fqcn !== '') items.push(menuItem(t('copyFqcn'), () => { copy(fqcn, t('copyFqcn')) }))
        items.push(menuItem(t('copyPath'), () => { copy(file, t('copyPath')) }))
        return items
      }

      /** The line-menu entries: the declared name when the line declares one. */
      function lineItems(row) {
        const text = row !== null && row !== undefined ? String(row.text ?? '') : ''
        const name = declaredName(text) || className
        const items = []
        if (name !== '') items.push(menuItem(t('copyClass'), () => { copy(name, t('copyClass')) }))
        items.push(menuItem(t('copyLine'), () => { copy(text, t('copyLine')) }))
        items.push(menuItem(t('copyPath'), () => { copy(file, t('copyPath')) }))
        return items
      }

      const parts = splitPath(file)
      const header = h('div', { style: styles.fileHeader },
        fileTypeTile(parts.name),
        className !== ''
          ? h('span', {
              style: styles.classChip,
              title: fqcn !== '' ? fqcn : className,
              onContextMenu: (event) => { open(event, classItems()) },
            }, className)
          : null,
        h('span', {
          style: { ...styles.cardTitle, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' },
          title: file,
        }, parts.name),
        data !== null ? tonePill('muted', `${String(data.total)}`) : null,
        h('button', {
          type: 'button',
          style: findOpen ? { ...styles.iconButton, ...styles.iconButtonOn } : styles.iconButton,
          title: t('findTitle'),
          'aria-label': t('findTitle'),
          onClick: () => {
            setFindOpen((open) => !open)
            if (!findOpen) {
              setTimeout(() => {
                const node = findRef.current
                if (node !== null && typeof node.focus === 'function') node.focus()
              }, 0)
            }
          },
        }, h(Icon, { name: 'search', size: 13 })),
        h('button', {
          type: 'button',
          style: styles.iconButton,
          title: t('refresh'),
          'aria-label': t('refresh'),
          disabled: loading,
          onClick: () => setNonce((current) => current + 1),
        }, h(Icon, { name: 'refresh', size: 13 })),
      )

      const findBar = findOpen
        ? h('div', { style: styles.findBar },
            h('input', {
              ref: findRef,
              style: styles.findInput,
              value: findQuery,
              placeholder: t('findPlaceholder'),
              spellCheck: false,
              onChange: (event) => setFindQuery(event.target.value),
            }),
            h('span', {
              style: hits.length === 0 && findQuery !== '' ? { ...styles.findCount, ...styles.findCountMiss } : styles.findCount,
            }, findQuery === ''
              ? ''
              : hits.length === 0
                ? t('findNone')
                : `${String(Math.min(activeIndex + 1, hits.length))}/${String(hits.length)}`),
            h('button', {
              type: 'button',
              style: styles.findButton,
              title: t('findPrev'),
              disabled: hits.length === 0,
              onClick: () => setActiveIndex((index) => (index - 1 + hits.length) % hits.length),
            }, '↑'),
            h('button', {
              type: 'button',
              style: styles.findButton,
              title: t('findNext'),
              disabled: hits.length === 0,
              onClick: () => setActiveIndex((index) => (index + 1) % hits.length),
            }, '↓'),
            h('button', {
              type: 'button',
              style: styles.findButton,
              title: t('findClose'),
              onClick: () => { setFindOpen(false); setFindQuery(''); setActiveIndex(0) },
            }, '✕'),
          )
        : null

      let bodyNode
      if (file === '') {
        bodyNode = h('div', { style: styles.centered },
          h('span', { style: styles.centeredTitle }, t('fileMissingTitle')),
          h('span', { style: styles.centeredText }, t('fileMissingText')),
        )
      } else if (error !== '') {
        bodyNode = h('div', { style: styles.centered },
          h('span', { style: styles.centeredTitle }, t('fileFailed')),
          h('span', { style: styles.centeredText }, error),
        )
      } else if (data === null) {
        bodyNode = h('div', { style: styles.centered },
          h('span', { style: styles.centeredText }, t('loadingCode')),
        )
      } else {
        bodyNode = h('div', { style: styles.codeScroll, className: SCROLL_CLASS, 'data-idea-code': '1' },
          ...data.lines.map((row) => {
            const ranges = hitsByLine.get(row.number)
            const isActive = row.number === activeRow
            const base = row.number === hit ? { ...styles.codeRow, ...styles.codeHit } : styles.codeRow
            return h('div', {
              key: row.number,
              // The hover tint comes from the sheet (inline styles cannot express
              // `:hover`); a hit row keeps its own inline background regardless.
              className: 'dsh-idea-code-row',
              ref: isActive ? activeRowRef : (row.number === hit ? hitRef : undefined),
              style: isActive ? { ...base, ...styles.codeMatchRow } : base,
              onContextMenu: (event) => { open(event, lineItems(row)) },
            },
              h('span', { style: ranges === undefined ? styles.codeMarkerIdle : styles.codeMarker }),
              h('span', {
                style: ranges === undefined ? styles.codeNumber : { ...styles.codeNumber, ...styles.codeNumberMarked },
              }, String(row.number)),
              h('span', { style: styles.codeText }, highlightLine(row.text, ranges, isActive ? activeHit : null)),
            )
          }),
          data.truncated === true
            ? h('div', { style: { ...styles.hint, padding: '6px 10px' } }, t('fileTruncated'))
            : null,
        )
      }

      return h('div', { style: styles.root, 'data-idea-file-view': '1' },
        header,
        findBar,
        bodyNode,
        h(ContextMenu, { menu, close }),
        toast !== '' ? h('div', { style: styles.toast }, toast) : null,
      )
    }

    /** The tab title seat for `idea-file`: `OrderService.java:42`. */
    function FileTitle(props) {
      let info = null
      try {
        info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      } catch { /* the record may not be committed yet; the registry still knows the file */ }
      const navigation = info && info.tab && info.tab.navigation ? info.tab.navigation : null
      const params = (navigation && navigation.params) || {}
      const payload = filePayloadOf(params)
      const file = payload !== null && typeof payload.file === 'string' ? payload.file : ''
      const line = payload !== null && Number.isInteger(payload.line) ? payload.line : 0
      const parts = splitPath(file)
      const text = file === '' ? 'idea-file' : `${parts.name}${line > 0 ? `:${String(line)}` : ''}`
      return h('span', {
        style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        title: file,
      }, text)
    }

    /** The one-per-file page type: every open is its own tab. */
    function fileDefinition(t) {
      return {
        id: FILE_ID,
        kind: FILE_KIND,
        multiple: true,
        title: () => t('fileTab'),
      }
    }

    /** The tab title seat for `idea-hierarchy`: the type's simple name. */
    function HierarchyTitle(props) {
      let info = null
      try {
        info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
      } catch { /* the record may not be committed yet */ }
      const navigation = info && info.tab && info.tab.navigation ? info.tab.navigation : null
      const params = (navigation && navigation.params) || {}
      const name = typeof params.name === 'string' && params.name !== '' ? params.name : ''
      const fqcn = typeof params.fqcn === 'string' ? params.fqcn : ''
      const text = name !== '' ? name : fqcn !== '' ? fqcn : 'idea-hierarchy'
      return h('span', {
        style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
        title: fqcn,
      }, text)
    }

    /** The one-per-type page type: a hierarchy drills into new tabs. */
    function hierarchyDefinition(t) {
      return {
        id: HIERARCHY_ID,
        kind: HIERARCHY_KIND,
        multiple: true,
        title: () => t('hierarchyTab'),
      }
    }

    /**
     * The inheritance tab for one declaration: its direct supertypes and every
     * transitive subtype in the workspace. A row drills (single click, new tab)
     * or opens the source (double click), which is IDEA's Ctrl+H behaviour
     * without a keyboard gesture of its own.
     */
    function HierarchyView(props) {
      const t = props && typeof props.t === 'function' ? props.t : (key) => key
      let params = {}
      try {
        const info = props && typeof props.useTabInfo === 'function' ? props.useTabInfo() : null
        params = (info && info.tab && info.tab.navigation && info.tab.navigation.params) || {}
      } catch { /* the record may not be committed yet */ }
      const root = typeof params.root === 'string' ? params.root : ''
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
      const fqcn = typeof params.fqcn === 'string' ? params.fqcn : ''
      const name = typeof params.name === 'string' ? params.name : ''
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [nonce, setNonce] = React.useState(0)
      const { menu, open, close } = useContextMenu()
      const { toast, show } = useToast()

      React.useEffect(() => {
        if (fqcn === '' && name === '') return undefined
        let alive = true
        setBusy(true)
        post('/index/hierarchy', { root, sessionId, fqcn, name })
          .then((reply) => {
            if (!alive) return
            setData(reply)
            setError('')
          })
          .catch((cause) => {
            if (!alive) return
            setData(null)
            setError(String(cause.message || cause))
          })
          .finally(() => { if (alive) setBusy(false) })
        return () => { alive = false }
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [root, sessionId, fqcn, name, nonce])

      // While the index builds the answer carries progress, so keep asking until
      // the page can actually draw a graph.
      React.useEffect(() => {
        if (data === null || (data.state !== 'building' && data.state !== 'idle')) return undefined
        const timer = setTimeout(() => { setNonce((current) => current + 1) }, BUILD_POLL_MS)
        return () => clearTimeout(timer)
      }, [data])

      function copyEntry(text, label) {
        if (typeof text !== 'string' || text === '') return
        void copyText(text).then((copied) => { show(copied ? `${label} ✓` : `${label} ✗`) })
      }

      function drill(type) {
        if (type === undefined || type === null) return
        setData(null)
        openHierarchyTab(type, { root, sessionId })
      }

      function openSource(type) {
        if (type === undefined || type === null || typeof type.file !== 'string' || type.file === '') return
        const right = hostContext?.sidebarRight
        if (right === undefined) return
        const payload = {
          root,
          sessionId,
          file: type.file,
          line: Number.isInteger(type.line) ? type.line : 1,
          className: typeof type.name === 'string' ? type.name : '',
          fqcn: typeof type.fqcn === 'string' ? type.fqcn : '',
          kind: typeof type.kind === 'string' ? type.kind : '',
        }
        const token = rememberFile(payload)
        right.openTab(FILE_KIND, { params: { ...payload, token } })
      }

      const typeRow = (type, depth, key) => {
        const parts = splitPath(type.file)
        const colors = TONES[kindTone(type.kind)]
        return h('button', {
          key,
          type: 'button',
          style: { ...styles.row, ...(depth > 0 ? { paddingLeft: 10 + depth * 12 } : null) },
          title: type.fqcn === '' ? parts.name : type.fqcn,
          onClick: () => { drill(type) },
          onDoubleClick: () => { openSource(type) },
          onContextMenu: (event) => {
            open(event, [
              menuItem(t('openFile'), () => { openSource(type) }),
              menuItem(t('hierarchyAction'), () => { drill(type) }),
              menuItem(t('copyFqcn'), () => { copyEntry(type.fqcn, t('copyFqcn')) }),
            ])
          },
        },
          h('span', { style: { ...styles.badge, color: colors.fg, background: colors.bg, borderColor: colors.border } }, kindLetter(type.kind)),
          h('span', { style: styles.fileText },
            h('span', { style: styles.fileName }, type.name),
            h('span', { style: styles.fileDir }, `${parts.dir}${parts.name}`),
          ),
        )
      }

      const declaration = data !== null && data.declaration !== null && data.declaration !== undefined
        ? data.declaration
        : null
      const supertypes = data !== null && Array.isArray(data.supertypes) ? data.supertypes : []
      const subtypes = data !== null && Array.isArray(data.subtypes) ? data.subtypes : []
      const unresolved = data !== null && Array.isArray(data.unresolvedSupertypes) ? data.unresolvedSupertypes : []
      const indexState = data !== null && typeof data.state === 'string' ? data.state : 'ready'

      const header = h('div', { style: styles.fileHeader },
        fileTypeTile(declaration !== null ? `${declaration.name}.java` : ''),
        declaration !== null
          ? h('span', {
              style: styles.classChip,
              title: declaration.fqcn,
              onContextMenu: (event) => {
                open(event, [
                  menuItem(t('openFile'), () => { openSource(declaration) }),
                  menuItem(t('copyFqcn'), () => { copyEntry(declaration.fqcn, t('copyFqcn')) }),
                ])
              },
            }, declaration.name)
          : null,
        h('span', {
          style: { ...styles.cardTitle, flex: '1 1 auto', overflow: 'hidden', textOverflow: 'ellipsis' },
          title: declaration !== null ? declaration.fqcn : fqcn,
        }, declaration !== null ? containerOf(declaration) : t('hierarchyTab')),
        declaration !== null
          ? h('button', {
              type: 'button',
              style: styles.iconButton,
              title: t('openFile'),
              'aria-label': t('openFile'),
              onClick: () => { openSource(declaration) },
            }, h(Icon, { name: 'file', size: 13 }))
          : null,
        h('button', {
          type: 'button',
          style: styles.iconButton,
          title: t('refresh'),
          'aria-label': t('refresh'),
          disabled: busy,
          onClick: () => { setNonce((current) => current + 1) },
        }, h(Icon, { name: 'refresh', size: 13 })),
      )

      let bodyNode
      if (error !== '') {
        bodyNode = h('div', { style: styles.centered },
          h('span', { style: { color: 'var(--dsw-alias-state-error-primary, #f85149)', display: 'inline-flex' } }, h(Icon, { name: 'alert', size: 22 })),
          h('span', { style: styles.centeredTitle }, t('hierarchyFailed')),
          h('span', { style: styles.centeredText }, error),
        )
      } else if (data === null) {
        bodyNode = h('div', { style: styles.centered },
          h('span', { style: styles.centeredText }, t('hierarchyLoading')),
        )
      } else if (indexState === 'building' || indexState === 'idle') {
        bodyNode = h('div', { style: styles.centered },
          h('span', { style: styles.centeredText },
            fill(t('indexBuilding'), { progress: String(data.progress ?? 0), files: String(data.files ?? '?') })),
        )
      } else if (declaration === null) {
        bodyNode = h('div', { style: styles.centered },
          h('span', { style: { color: LABEL_3, opacity: '0.9' } }, h(Icon, { name: 'alert', size: 22 })),
          h('span', { style: styles.centeredTitle }, t('hierarchyEmpty')),
          h('span', { style: styles.centeredText }, t('hierarchyNotFound').replace('{name}', fqcn !== '' ? fqcn : name)),
        )
      } else {
        const sections = []
        sections.push(h('div', { key: 'supers:head', style: styles.section },
          h('span', { style: styles.sectionTitle }, t('supertypes')),
          h('span', { style: styles.sectionCount }, String(supertypes.length)),
        ))
        sections.push(supertypes.length === 0
          ? h('div', { key: 'supers:none', style: styles.hint }, t('noSupertypes'))
          : h('div', { key: 'supers:list', style: styles.list },
              ...supertypes.map((type, at) => typeRow(type, 0, `super:${at}:${type.fqcn}`))))
        sections.push(h('div', { key: 'subs:head', style: styles.section },
          h('span', { style: styles.sectionTitle }, t('subtypes')),
          h('span', { style: styles.sectionCount }, String(subtypes.length)),
        ))
        sections.push(subtypes.length === 0
          ? h('div', { key: 'subs:none', style: styles.hint }, t('noSubtypes'))
          : h('div', { key: 'subs:list', style: styles.list },
              ...subtypes.map((type, at) => typeRow(type, Math.max(0, Number(type.depth) || 1) - 1, `sub:${at}:${type.fqcn}`))))
        if (unresolved.length > 0) {
          sections.push(h('div', { key: 'unresolved', style: styles.hint },
            t('unresolvedSupertypes').replace('{names}', unresolved.join(', ')),
          ))
        }
        if (data.truncated === true) {
          sections.push(h('div', { key: 'truncated', style: styles.hint }, t('hierarchyTruncated')))
        }
        bodyNode = h('div', { style: styles.scroll, className: SCROLL_CLASS, 'data-idea-hierarchy': '1' }, ...sections)
      }

      return h('div', { style: styles.root },
        header,
        bodyNode,
        h(ContextMenu, { menu, close }),
        toast !== '' ? h('div', { style: styles.toast }, toast) : null,
      )
    }

    return {
      inject: ['slots', 'sidebarRightTabs', 'sidebarRight', 'shortcuts', 'locale'],
      /**
       * Test seam only: `panelMemory` is module state so the panel can restore
       * where the user left off, and the offline browser suite needs to simulate a
       * fresh page between checks. DSH itself never calls this.
       */
      resetPanelState() {
        panelMemory.view = 'search'
        panelMemory.query = ''
        panelMemory.kindFilter = ''
        panelMemory.page = 0
        panelMemory.pageSize = DEFAULT_PAGE_SIZE
        panelMemory.fileQuery = ''
        panelMemory.filePage = 0
        panelMemory.filePageSize = DEFAULT_PAGE_SIZE
        panelMemory.fileMode = 'list'
        panelMemory.fileExpanded = []
        panelMemory.recentQuery = ''
        panelMemory.everywhereQuery = ''
        panelMemory.textQuery = ''
        panelMemory.textCase = false
        panelMemory.textRegex = false
        forgetSearchMemory()
      },
      apply(ctx) {
        hostContext = ctx

        // The scrollbar skin (see `SCROLL_CSS`): one `<style>` element, scoped to
        // `SCROLL_CLASS`, appended to the document head for as long as the plugin is
        // enabled. It is decoration, not a requirement — a host whose document has
        // no head still gets a working panel and the browser's default bars.
        ctx.effect(() => {
          if (typeof document === 'undefined' || document === null) return undefined
          const head = document.head
          if (head === null || head === undefined || typeof document.createElement !== 'function') return undefined
          // A re-enable must not stack sheets: the disposer removes this one, but a
          // host that disposed late could have left the previous copy behind.
          const stale = typeof document.querySelector === 'function'
            ? document.querySelector('style[data-dsh-idea-plugin="scroll"]')
            : null
          if (stale !== null && stale !== undefined && typeof stale.remove === 'function') stale.remove()
          const style = document.createElement('style')
          style.setAttribute('data-dsh-idea-plugin', 'scroll')
          style.textContent = SCROLL_CSS
          head.appendChild(style)
          return () => {
            if (style.parentNode !== null && style.parentNode !== undefined) style.parentNode.removeChild(style)
          }
        }, 'dsh-idea-plugin: scroll skin')

        let translate
        try {
          translate = ctx.locale.bind(NS)
          ctx.effect(() => ctx.locale.register(NS, {
            zh: {
              tab: 'dsh-idea-plugin',
              guide: '按名称检索 Java 类',
              searchTab: '类检索',
              filesTab: '文件',
              filePlaceholder: '输入文件名或路径，如 UserController / service/order',
              fileHint: '按文件名优先、路径其次匹配整个工程，双击打开代码（与类检索同一套分页）',
              emptyFileTitle: '按文件名检索',
              noFiles: '没有匹配的文件',
              recentTab: '最近',
              recentPlaceholder: '过滤最近打开过的文件',
              recentHint: '按打开顺序排列，最新的在最前；双击打开代码，Ctrl+E 随时回到这里',
              emptyRecentTitle: '还没有最近打开的文件',
              noRecent: '没有匹配的最近文件',
              recentBusy: '正在读取最近记录…',
              commandRecent: '最近打开的文件',
              textTab: '文本',
              textPlaceholder: '在工程所有文件里搜内容，如 订单不存在',
              textHint: '按文件内容匹配（每次查询都会读文件，Ctrl+Shift+F 随时回到这里）；支持正则与大小写开关',
              textEmptyTitle: '在文件内容里检索',
              textSearching: '正在扫描工程文件…',
              textNoResults: '没有匹配的文本',
              textNotFoundPartial: '已扫描的部分里没有匹配，但还有文件没扫到',
              textCoverageCount: '已扫描 {files} / {total} 个文件',
              textCoverageCapped: '已扫描 {files} 个文件；文件列表已达上限，可能还有文件没被扫描',
              textCoverageMoved: '已扫描 {files} 个文件；扫描期间文件清单有变化，可能有文件没扫到',
              textRescan: '重新扫描',
              textMore: '继续扫描剩余文件',
              textMoreBusy: '正在扫描…',
              textCase: '区分大小写',
              textRegex: '正则',
              textSummary: '{total} 处匹配 · 扫描 {files} 个文件 · {ms} ms',
              textCapped: '本页已装满匹配（继续扫描能看到更多），缩小关键词可获得更精确的结果',
              textPartial: '扫描范围已截断（已扫描 {files} 个文件），结果可能不完整',
              textFileCapped: '{files} 个文件的匹配数超过单文件上限，每个文件只显示前 50 处',
              textFailed: '这次扫描没有完成（原因见下方状态栏），不能据此断言工程里没有这段文本',
              commandText: '在工程中查找文本',
              searchEverywhere: '随处搜索',
              everywherePlaceholder: '类、文件、最近打开的文件（双击 Shift 打开）',
              everywhereHint: '输入类名、文件名或路径；类结果可右键查看继承层级，双击 Shift 随时回到这里',
              everywhereClasses: '类',
              everywhereFiles: '文件',
              everywhereRecent: '最近',
              hierarchyTab: '继承层级',
              hierarchyAction: '查看实现类',
              hierarchyUnavailable: '继承层级需要工程上下文，请从类检索或随处搜索的结果里打开',
              hierarchyFailed: '读取继承关系失败',
              hierarchyLoading: '正在读取继承关系…',
              hierarchyEmpty: '这个类型不在索引里',
              hierarchyNotFound: '索引里没有 {name}：可能是外部类库、生成代码，或索引还没建完',
              supertypes: '父类型',
              subtypes: '子类型与实现',
              noSupertypes: '没有父类型（直接继承 Object，或未声明）',
              noSubtypes: '工程里没有它的子类型或实现',
              unresolvedSupertypes: '未能在工程里定位：{names}',
              hierarchyTruncated: '子类型太多，只列出了前 500 个',
              pickerPlaceholder: '按类名模糊过滤，如 bdb',
              pickerEmpty: '没有匹配的实现类',
              pickerHint: '↑↓ 选择 · Enter 打开源码 · 右键看继承层级 · Esc 关闭',
              gitTab: 'Git',
              searchPlaceholder: '输入类名，如 OrderService / Shop-CommerceOrder',
              searchHint: '支持类名、包名/路径片段与驼峰缩写，用 - 或 / 组合（Ctrl+Shift+N 打开）',
              commandSearch: '检索 Java 类',
              clear: '清空',
      close: '关闭',
              refresh: '刷新',
              repoPath: '仓库根目录',
              repoPathHint: '仓库根目录（默认跟随会话工作区）',
              usingSessionRoot: '根目录：当前会话工作区',
              connected: '已连接宿主',
              connecting: '连接中…',
              clean: '工作树干净',
              cleanTitle: '工作树干净',
              cleanText: '没有暂存、修改或未跟踪的文件。',
              changes: '{count} 个文件有改动',
              staged: '已暂存',
              change_M: '修改',
              change_A: '新增',
              change_D: '删除',
              change_R: '重命名',
              change_C: '复制',
              change_T: '类型变更',
              change_U: '冲突',
              'change_?': '未跟踪',
              unstaged: '未暂存',
              notRepoTitle: '不是 Git 仓库',
              notRepoText: '把上面的根目录改成仓库所在目录（例如 ~/projects/my-app），再点刷新。',
              loadingGit: '正在读取仓库状态…',
              loadingDiff: '正在读取差异…',
              emptyDiff: '没有差异内容（可能是二进制文件或空改动）。',
              untrackedNoDiff: '未跟踪文件还没有可比较的改动；双击这一行或在右键里「打开文件」查看内容。',
              viewFailed: '这个视图渲染失败了',
              emptySearchTitle: '按类名检索',
              noResults: '没有匹配的类型',
              searching: '检索中…',
              truncatedHint: '目录文件过多：已索引 {n} / 共 {total} 个文件，未索引的部分搜不到；建议把根目录定位到具体项目',
              otherKinds: '当前类型没有匹配，其它类型有 {n} 条',
              showAllKinds: '查看全部类型',
              viewList: '列表',
              viewDir: '目录',
              viewModule: '模块',
              repoRoot: '（仓库根）',
              groupBy: '分组依据',
              expandAll: '展开全部',
              collapseAll: '折叠全部',
              filesTruncatedHint: '目录文件过多，只列出了前一部分；建议把根目录定位到具体项目',
              filesTreeCapped: '这一页树只画了前 {rows} 个匹配（共 {total} 个），缩小关键词可以看到全部',
              filesTreeListingCapped: '文件清单本身只到 {rows} 个（已达上限），可能还有文件没被列出',
              filesTreeWorkspaceCapped: '工程共 {total} 个文件，这里只画了前 {rows} 个；输入关键词可以把目标找出来',
              filesExpandAskTitle: '全部展开',
              filesExpandAsk: '这一棵树有 {files} 个文件，全部展开会一次画出所有行，可能会卡一下。要继续吗？',
              filesExpandYes: '继续展开',
              filesExpandNo: '取消',
              readOnly: '只读',
              indexBuilding: '正在索引 Java 类…{progress}%（共 {files} 个文件）',
              indexReady: '索引就绪：{total} 个类型 · {files} 个文件 · {failed} 个解析失败 · {ms} ms',
              rebuilding: '后台正在同步索引，先显示上一次的结果',
              fileTab: '类源码',
              loadingCode: '读取源码…',
              fileFailed: '打不开这个文件',
              fileTruncated: '文件过长，只显示前 4000 行。',
              fileMissingTitle: '这个标签没有文件信息',
              fileMissingText: '从左侧检索结果里重新点开一个类。',
              copyClass: '复制类名',
              copyFqcn: '复制全限定名',
              copyLine: '复制这一行',
              copyPath: '复制文件路径',
              findTitle: '在文件中查找（Ctrl+F）',
              findPlaceholder: '查找',
              findNone: '无匹配',
              findPrev: '上一个（Shift+Enter）',
              findNext: '下一个（Enter）',
              findClose: '关闭查找（Esc）',
              envTitle: '环境检查',
              envDismiss: '知道了',
              envFix: '运行',
              env_node: 'Node.js {version} · {platform}',
              env_node_old: 'Node.js {version} 版本过旧，本插件需要 22 以上。',
              env_parser: 'Java 解析器已加载（语法树模式）。',
              env_parser_missing: '未安装 java-parser，类检索退化为正则模式（只识别顶层类型）。',
              env_service_fs: '缺少 fs 服务，读不到源码。',
              env_service_webServer: '缺少 webServer 服务，面板拿不到数据。',
              env_service_connection: '缺少连接鉴权服务，所有请求都会被拒绝。',
              env_cache: '索引缓存可写：{dir}',
              env_cache_broken: '索引缓存不可写（{reason}），每次启动都要重建索引。',
              env_git: '{version} · {path}',
              env_git_broken: '找到了 {path}，但执行失败，Git 视图不可用。',
              env_git_missing: '未找到 git：PATH 与常见安装目录都没查到（共查 {searched} 处），Git 视图不可用，类检索与文件搜索不受影响。可在插件配置里填 gitPath，或设置环境变量 DSH_IDEA_GIT。',
              env_watch: '文件改动会被实时捕获。',
              env_watch_poll: '当前平台不支持递归监听，改动每 {seconds} 秒轮询一次。',
              filterAll: '全部',
              filter_class: '类',
              filter_interface: '接口',
              filter_enum: '枚举',
              filter_annotation: '注解',
              previewHint: '选中结果后在这里预览源码',
              loadingPreview: '正在读取源码…',
              openInTab: '在标签页中打开',
              openFile: '打开文件',
              showDiff: '查看差异',
              prevPage: '上一页',
              nextPage: '下一页',
              pageInfo: '第 {page}/{pages} 页 · 共 {total} 条',
              pageSize: '每页条数',
              pageSizeOption: '{n} 条/页',
            },
            en: {
              tab: 'Class Search',
              guide: 'Find Java classes by name',
              searchTab: 'Classes',
              filesTab: 'Files',
              filePlaceholder: 'File name or path, e.g. UserController / service/order',
              fileHint: 'File name first, path second, across the whole project; double-click to open (same paging as class search)',
              emptyFileTitle: 'Go to file',
              noFiles: 'No matching files',
              recentTab: 'Recent',
              recentPlaceholder: 'Filter recently opened files',
              recentHint: 'Ordered by when they were opened, newest first; double-click to open. Ctrl+E comes back here.',
              emptyRecentTitle: 'Nothing opened yet',
              noRecent: 'No matching recent files',
              recentBusy: 'Reading the recent list…',
              commandRecent: 'Recent files',
              textTab: 'Text',
              textPlaceholder: 'Search file contents, e.g. order not found',
              textHint: 'Matches inside files, not names (every query reads files; Ctrl+Shift+F comes back here). Regex and case toggles included.',
              textEmptyTitle: 'Find in path',
              textSearching: 'Scanning workspace files…',
              textNoResults: 'No matching text',
              textNotFoundPartial: 'Nothing in the part scanned so far, but some files were not read',
              textCoverageCount: 'Scanned {files} / {total} files',
              textCoverageCapped: 'Scanned {files} files; the file listing hit its cap, so more may exist',
              textCoverageMoved: 'Scanned {files} files; the file list changed during the scan, so some files may be missing',
              textRescan: 'Scan again',
              textMore: 'Scan the rest of the workspace',
              textMoreBusy: 'Scanning…',
              textCase: 'Match case',
              textRegex: 'Regex',
              textSummary: '{total} matches · {files} files scanned · {ms} ms',
              textCapped: 'This page is full of matches (continue the scan to see more) — narrow the query for a precise answer',
              textPartial: 'Scan truncated ({files} files scanned), so results may be incomplete',
              textFileCapped: '{files} files have more hits than one page keeps; each shows its first 50',
              textFailed: 'This scan did not finish (the status line has the reason), so nothing can be said about the project',
              commandText: 'Find text in the project',
              searchEverywhere: 'Search everywhere',
              everywherePlaceholder: 'Classes, files and recent files (double Shift)',
              everywhereHint: 'Type a class, a file name or a path; right-click a class to see its hierarchy, or double Shift to come back here',
              everywhereClasses: 'Classes',
              everywhereFiles: 'Files',
              everywhereRecent: 'Recent',
              hierarchyTab: 'Hierarchy',
              hierarchyAction: 'Show implementations',
              hierarchyUnavailable: 'The hierarchy needs a workspace, so open it from a class result',
              hierarchyFailed: 'Could not read the hierarchy',
              hierarchyLoading: 'Reading the hierarchy…',
              hierarchyEmpty: 'This type is not in the index',
              hierarchyNotFound: '{name} is not in the index: it may come from a library, generated code, or an unfinished build',
              supertypes: 'Supertypes',
              subtypes: 'Subtypes and implementations',
              noSupertypes: 'No supertypes (it extends Object or declares none)',
              noSubtypes: 'Nothing in the workspace extends or implements it',
              unresolvedSupertypes: 'Not found in the workspace: {names}',
              hierarchyTruncated: 'Too many subtypes; only the first 500 are listed',
              pickerPlaceholder: 'Filter by type name, e.g. bdb',
              pickerEmpty: 'No matching implementation',
              pickerHint: '↑↓ to move · Enter opens the source · right-click for the hierarchy · Esc to close',
              gitTab: 'Git',
              searchPlaceholder: 'Type a class name, e.g. OrderService / Shop-CommerceOrder',
              searchHint: 'Name, package/path fragment or camel-case initials; combine with - or / (Ctrl+Shift+N opens)',
              commandSearch: 'Search Java classes',
              clear: 'Clear',
      close: 'Close',
              refresh: 'Refresh',
              repoPath: 'Repository root',
              repoPathHint: 'Repository root (session workspace by default)',
              usingSessionRoot: 'Root: the session workspace',
              connected: 'Host connected',
              connecting: 'Connecting…',
              clean: 'Working tree clean',
              cleanTitle: 'Working tree clean',
              cleanText: 'Nothing staged, modified or untracked.',
              changes: '{count} changed file(s)',
              staged: 'Staged',
              change_M: 'Modified',
              change_A: 'Added',
              change_D: 'Deleted',
              change_R: 'Renamed',
              change_C: 'Copied',
              change_T: 'Type changed',
              change_U: 'Conflicted',
              'change_?': 'Untracked',
              unstaged: 'Changes',
              notRepoTitle: 'Not a Git repository',
              notRepoText: 'Point the root above at a repository (for example ~/projects/my-app), then refresh.',
              loadingGit: 'Reading repository state…',
              loadingDiff: 'Reading the diff…',
              emptyDiff: 'No diff content (binary file or empty change).',
              untrackedNoDiff: 'This file is untracked, so there is no diff yet. Double-click the row (or use “Open file”) to read it.',
              viewFailed: 'This view failed to render',
              emptySearchTitle: 'Search by class name',
              noResults: 'No matching types',
              searching: 'Searching…',
              truncatedHint: 'Too many files here — indexed {n} of {total}; the rest is not searchable. Point the root at one project.',
              otherKinds: 'Nothing of this kind matches, but other kinds have {n} hits',
              showAllKinds: 'Show all kinds',
              viewList: 'List',
              viewDir: 'Directories',
              viewModule: 'Modules',
              repoRoot: '(repository root)',
              groupBy: 'Group by',
              expandAll: 'Expand all',
              collapseAll: 'Collapse all',
              filesTruncatedHint: 'Too many files in this root — only part of the list is shown. Point the root at one project.',
              filesTreeCapped: 'This tree draws the first {rows} of {total} matches — narrow the query to see them all',
              filesTreeListingCapped: 'The file listing itself stops at {rows} files (its cap) — more may exist',
              filesTreeWorkspaceCapped: 'The workspace holds {total} files; this tree draws the first {rows} — type a query to pick yours',
              filesExpandAskTitle: 'Expand all',
              filesExpandAsk: 'This tree holds {files} files; expanding draws every row at once and may stall the panel. Continue?',
              filesExpandYes: 'Expand anyway',
              filesExpandNo: 'Cancel',
              readOnly: 'read-only',
              indexBuilding: 'Indexing Java classes… {progress}% ({files} files)',
              indexReady: 'Index ready: {total} types · {files} files · {failed} failed · {ms} ms',
              rebuilding: 'Syncing the index in the background — showing the previous build',
              fileTab: 'Source',
              loadingCode: 'Reading the file…',
              fileFailed: 'Cannot open this file',
              fileTruncated: 'The file is long; only the first 4000 lines are shown.',
              fileMissingTitle: 'This tab has no file',
              fileMissingText: 'Open a class again from the search results.',
              copyClass: 'Copy class name',
              copyFqcn: 'Copy fully qualified name',
              copyLine: 'Copy this line',
              copyPath: 'Copy file path',
              findTitle: 'Find in file (Ctrl+F)',
              findPlaceholder: 'Find',
              findNone: 'No matches',
              findPrev: 'Previous match (Shift+Enter)',
              findNext: 'Next match (Enter)',
              findClose: 'Close find (Esc)',
              envTitle: 'Environment check',
              envDismiss: 'Dismiss',
              envFix: 'run',
              env_node: 'Node.js {version} · {platform}',
              env_node_old: 'Node.js {version} is too old; this plugin needs 22 or newer.',
              env_parser: 'Java parser loaded (syntax-tree mode).',
              env_parser_missing: 'java-parser is not installed; class search falls back to a regex scan (top-level types only).',
              env_service_fs: 'The fs service is missing, so sources cannot be read.',
              env_service_webServer: 'The webServer service is missing, so the panel has no API.',
              env_service_connection: 'The connection service is missing, so every request is refused.',
              env_cache: 'Index cache is writable at {dir}.',
              env_cache_broken: 'Index cache is not writable ({reason}); the index rebuilds on every start.',
              env_git: '{version} · {path}',
              env_git_broken: 'git was found at {path} but could not be run, so the Git view is unavailable.',
              env_git_missing: 'git was not found on PATH or in the usual install folders ({searched} places searched), so the Git view is unavailable (class and file search still work). Pin it with the plugin config gitPath or DSH_IDEA_GIT.',
              env_watch: 'File changes are picked up live.',
              env_watch_poll: 'This platform cannot watch recursively; changes are picked up every {seconds} s.',
              filterAll: 'All',
              filter_class: 'Class',
              filter_interface: 'Interface',
              filter_enum: 'Enum',
              filter_annotation: 'Annotation',
              previewHint: 'Select a result to preview its source here',
              loadingPreview: 'Loading source…',
              openInTab: 'Open in a tab',
              openFile: 'Open file',
              showDiff: 'Show diff',
              prevPage: 'Previous page',
              nextPage: 'Next page',
              pageInfo: 'Page {page}/{pages} · {total} matches',
              pageSize: 'Page size',
              pageSizeOption: '{n} per page',
            },
          }), 'dsh-idea-plugin: locale')
        } catch (cause) {
          report('locale', cause)
        }

        try {
          ctx.effect(() => ctx.sidebarRightTabs.register({
            id: 'dsh-idea-plugin',
            kind: KIND,
            priority: 'extension',
            title: () => translate('tab'),
            guide: [
              {
                id: 'search',
                order: 20,
                title: () => translate('tab'),
                description: () => translate('guide'),
              },
            ],
          }), 'dsh-idea-plugin: tab type')
        } catch (cause) {
          report('tabType', cause)
        }

        try {
          ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: 'dsh-idea-plugin',
            locale: NS,
          }, IdeaPanel)), 'dsh-idea-plugin: panel body')
        } catch (cause) {
          report('body', cause)
        }

        // One tab per opened file: `multiple` gives every open a fresh address,
        // and the title seat below replaces the static title with the file name.
        try {
          ctx.effect(() => ctx.sidebarRightTabs.register(fileDefinition(translate)), 'dsh-idea-plugin: file type')
        } catch (cause) {
          report('fileType', cause)
        }

        try {
          ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: FILE_ID,
            locale: NS,
          }, FileView)), 'dsh-idea-plugin: file body')
        } catch (cause) {
          report('fileBody', cause)
        }

        try {
          ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: FILE_ID,
          }, FileTitle)), 'dsh-idea-plugin: file title')
        } catch (cause) {
          report('fileTitle', cause)
        }

        // The hierarchy tab follows the file tab: one tab per drilled type, so a
        // click can walk up and down the graph without losing the previous step.
        try {
          ctx.effect(() => ctx.sidebarRightTabs.register(hierarchyDefinition(translate)), 'dsh-idea-plugin: hierarchy type')
        } catch (cause) {
          report('hierarchyType', cause)
        }

        try {
          ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab',
            key: HIERARCHY_ID,
            locale: NS,
          }, HierarchyView)), 'dsh-idea-plugin: hierarchy body')
        } catch (cause) {
          report('hierarchyBody', cause)
        }

        try {
          ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab.title', () => ctx.slots.register({
            name: 'sidebar.right.pane.tab.title',
            key: HIERARCHY_ID,
          }, HierarchyTitle)), 'dsh-idea-plugin: hierarchy title')
        } catch (cause) {
          report('hierarchyTitle', cause)
        }

        // IDEA's Search Everywhere gesture is a double tap of Shift, which no
        // shortcut profile can express, so it is a plain window listener. The
        // effect's disposer removes it when the plugin is disabled; the guard
        // keeps Shift used for text selection or IME from opening the panel.
        ctx.effect(() => {
          if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
          let lastShift = 0
          const onKeyDown = (event) => {
            if (event.key !== 'Shift' || event.repeat === true) return
            if (event.ctrlKey || event.metaKey || event.altKey) return
            const target = event.target
            // A Shift inside a text field is selection or IME input, not a gesture.
            if (target !== null && target !== undefined && (target.isContentEditable === true
              || target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) {
              return
            }
            if (event.isComposing === true) return
            const now = Date.now()
            if (lastShift !== 0 && now - lastShift <= SHIFT_WINDOW_MS) {
              lastShift = 0
              try {
                ctx.sidebarRight.openTab(KIND)
                requestEverywhereView()
              } catch (cause) {
                report('everywhere', cause)
              }
              return
            }
            lastShift = now
          }
          window.addEventListener('keydown', onKeyDown)
          return () => {
            window.removeEventListener('keydown', onKeyDown)
          }
        }, 'dsh-idea-plugin: double Shift')

        // Ctrl+Shift+N opens the panel and focuses its search box — IDEA's
        // "go to file" gesture. Ctrl+N alone is the desktop's "new session".
        // Registration can reject (a duplicate id or an overlapping default), so
        // a failed binding must not take the panel down with it.
        ctx.effect(() => {
          try {
            const registration = ctx.shortcuts.register({
              id: 'dsh-idea-plugin.search',
              label: () => translate('commandSearch'),
              aliases: ['class search', 'find class', 'idea search'],
              defaults: {
                'desktop:windows': { code: 'KeyN', modifiers: ['primary', 'shift'] },
                'desktop:macos': { code: 'KeyN', modifiers: ['primary', 'shift'] },
                'desktop:linux': { code: 'KeyN', modifiers: ['primary', 'shift'] },
                // The Web runtime rejects most browser-reserved combinations, so
                // only the two profiles that accept primary+shift are bound here;
                // `web:linux` stays unbound (`bindingIssue` → `unsupported-browser`).
                'web:windows': { code: 'KeyN', modifiers: ['primary', 'shift'] },
                'web:macos': { code: 'KeyN', modifiers: ['primary', 'shift'] },
              },
              regions: ['page', 'editable'],
              modals: [],
              resolve: () => ({
                status: 'handled',
                run: () => {
                  ctx.sidebarRight.openTab(KIND)
                  requestSearchFocus()
                },
              }),
            })
            return registration
          } catch (cause) {
            report('shortcut', cause)
            ctx.logger?.warn?.(`[${NS}] Ctrl+Shift+N is unavailable: ${String(cause?.message ?? cause)}`)
            return undefined
          }
        }, 'dsh-idea-plugin: Ctrl+Shift+N')

        // Ctrl+E is IDEA's "recent files": same open-then-focus hand-off, only the
        // view differs. Same failure contract: a rejected binding stays quiet.
        ctx.effect(() => {
          try {
            const registration = ctx.shortcuts.register({
              id: 'dsh-idea-plugin.recent',
              label: () => translate('commandRecent'),
              aliases: ['recent files', 'recently opened', 'idea recent'],
              defaults: {
                'desktop:windows': { code: 'KeyE', modifiers: ['primary'] },
                'desktop:macos': { code: 'KeyE', modifiers: ['primary'] },
                'desktop:linux': { code: 'KeyE', modifiers: ['primary'] },
                'web:windows': { code: 'KeyE', modifiers: ['primary'] },
                'web:macos': { code: 'KeyE', modifiers: ['primary'] },
              },
              regions: ['page', 'editable'],
              modals: [],
              resolve: () => ({
                status: 'handled',
                run: () => {
                  ctx.sidebarRight.openTab(KIND)
                  requestRecentView()
                },
              }),
            })
            return registration
          } catch (cause) {
            report('shortcut', cause)
            ctx.logger?.warn?.(`[${NS}] Ctrl+E is unavailable: ${String(cause?.message ?? cause)}`)
            return undefined
          }
        }, 'dsh-idea-plugin: Ctrl+E')

        // Ctrl+Shift+F is IDEA's "find in path": the text view scans file
        // contents, so it is a separate command rather than a mode of the class
        // box. A host that reserves the chord rejects the registration and the
        // header's Text tab stays the way in.
        ctx.effect(() => {
          try {
            const registration = ctx.shortcuts.register({
              id: 'dsh-idea-plugin.text',
              label: () => translate('commandText'),
              aliases: ['find in path', 'search text', 'idea text'],
              defaults: {
                'desktop:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
                'desktop:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
                'desktop:linux': { code: 'KeyF', modifiers: ['primary', 'shift'] },
                'web:windows': { code: 'KeyF', modifiers: ['primary', 'shift'] },
                'web:macos': { code: 'KeyF', modifiers: ['primary', 'shift'] },
              },
              regions: ['page', 'editable'],
              modals: [],
              resolve: () => ({
                status: 'handled',
                run: () => {
                  ctx.sidebarRight.openTab(KIND)
                  requestTextView()
                },
              }),
            })
            return registration
          } catch (cause) {
            report('shortcut', cause)
            ctx.logger?.warn?.(`[${NS}] Ctrl+Shift+F is unavailable: ${String(cause?.message ?? cause)}`)
            return undefined
          }
        }, 'dsh-idea-plugin: Ctrl+Shift+F')

      },
    }
  },
})
