# Architecture contracts — agent reference

Read this before changing a route, the indexer, Git handling or the panel.
Rationale for these seams lives in `docs/DESIGN.md`; this file is the rule set.

## Two halves, one prefix

The browser half never touches the filesystem, Git or the index. It posts JSON to
`/dsh-idea-plugin/api/<route>` and renders the reply. Every route is registered
through `connection.requestRejection` and fails closed when the service is absent.

| Route | Purpose |
|---|---|
| `/health` | package/plugin/router identity, so the panel can prove it reached its host |
| `/env/check` | what this install is missing (parser, git, watch support) and the fix |
| `/scan` | workspace file counts and sizes, used by the empty state |
| `/git/status` · `/git/modules` · `/git/log` · `/git/diff` | read-only Git explorer |
| `/index/status` · `/index/start` | index lifecycle and cold-start trigger |
| `/index/search` | class/interface/enum/annotation search, scored, paged |
| `/index/files` | path search over the walked tree, paged; `paths: true` switches to tree mode and answers `paths` (the whole match set, sorted, capped at `FILE_TREE_MAX = 5000`), `pathsTruncated`, `treeLimit` and `modules` (`modulesOf`: one entry per directory holding `pom.xml`/`build.gradle`/`build.gradle.kts`), with `results: []` — one page cannot be cut into a tree without cutting a directory in half. An empty `query` returns the whole listing in both modes (that is what the panel draws under an empty box), so `pathsTruncated` is the only signal that the tree is partial |
| `/index/preview` · `/index/file` | fenced file reads for the preview pane and the file tab |
| `/index/hierarchy` | supertypes, transitive subtypes, unresolved parents |
| `/index/text` | content scan of the workspace (`lib/text.js`), `IDEA_BAD_QUERY`/`IDEA_BAD_PATTERN`; takes `start`/`startFile`/`budgetMs` (clamped 1–60 s) and returns `totalFiles`, `covered`, `next`, `nextFile`, `budgetMs` so a scan too big for one budget continues instead of lying. `startFile` is the cursor that survives a refreshed listing (the indexer replaces its list in the background); `covered` is the positions a page advanced past, so page counts add up without re-counting the boundary file; `fileCapped` says a file held more hits than one page keeps; `truncatedFiles` (the listing itself was capped, so there is no honest total) is forwarded from `indexer.paths` and keeps the coverage strip up even after a page finishes. `listingId`/`listing` (hash of the file list, from `indexer.paths`) + the reply's `listingMoved` are the completeness contract: a page read against a *different* list can be appended to, but never added up into "read everything" — a file inserted above the cursor is behind every position the cursor knows, so the panel offers a fresh scan instead of a total |
| `/recent/list` · `/recent/touch` | recent-files store beside the index cache |

### Route rules

1. Validate the body; throw `ApiError(code, message, status)` (default 400) for
   user mistakes, `GitError(code, message, status)` for Git failures. Codes are
   stable `IDEA_*` / `IDEA_GIT_*` strings the panel shows verbatim.
2. Resolve the workspace with `resolveRoot(ctx, body)` — never trust a raw path.
3. Keep replies boringly shaped: one documented object; lists carry
   `total/offset/limit`; no host paths beyond what the panel displays.
4. A new route gets a host check for success **and** for its refusal path.

## Index

- Per workspace root; `.java` files parsed with `java-parser`, regex fallback when
  the parser fails (entries marked `via: 'regex'`).
- Cache: `%LOCALAPPDATA%\dsh-idea-plugin\index` on Windows,
  `$XDG_CACHE_HOME`/`~/.cache` elsewhere. `recent.json` sits beside it.
- **Any change to the entry shape or extraction semantics bumps `CACHE_VERSION`.**
  A stale cache that lacks a field fails silently in the UI.
- Caps are deliberate: 400,000 files, 1 MiB / 4000 lines per read, 500 hierarchy
  subtypes, 16 depth levels, 60 recent files per root, 50 roots, 5,000 paths per
  tree reply (`FILE_TREE_MAX`, ~600 kB; 20,000 measured 2.4 MB per keystroke).
- `fs.watch` is recursive on Windows/macOS; Linux polls. One long-lived watcher,
  never two.
- **A query must never walk the tree** (`docs/PERFORMANCE.md` §7 P0). `search()` and
  `searchFiles()` answer from memory and call `requestReconcile()`; a cold root
  answers `state: 'building'` / `pending: true` and the panel polls again. One
  reconcile per root: `reconcile()` registers its promise in `reconciles` *before*
  the first await, so a keystroke burst, `/index/start`, a watcher flush and the
  five-minute timer share one walk. `announce()` is the fire-and-forget form the
  routes use.
- `paths(root)` hands the "Go to File" listing to the Text scan so it does not walk
  again; it answers `pending` while the first listing is being built.
- A truncated or timed-out walk (`truncated`, `timedOut`, or `skipped > 0`) makes
  the build **merge** (`build(root, files, { prune: false })`) — never prune. The
  only entry point is `completeListing(listed)`; a guard that checks `truncated`
  alone loses the rows of every timed-out listing. Rows are only deleted by a
  complete walk. `stats()` exposes
  `{ walks, reconciles, prunes, skipped, lastWalkMs, roots, inFlight }` for the
  suites.
- `reconcile()` is abortable: it creates an `AbortController`, passes its signal to
  the walk, the listing and `build`, and `forget()`/`dispose()` abort it and mark the
  root `closed` so a late walk cannot repopulate a map or write a cache.
  `start(root, { force: true })` re-reads the listing instead of reusing the 60 s
  cache.
- Search replies measure the query (`ms`), not the walk (`scanMs`/`scoreMs` for the
  type search, `listMs` for `searchFiles`).
  `createIndexer({ collect, list })` injects the two walkers so a test can count
  walks or hand over a truncated/timed-out listing without a huge fixture.
- After a restart the first reconcile is always a full stat walk (`loadCache` sets
  `sinceFull` to `FULL_WALK_EVERY`), so renames made while the plugin was off are
  seen at once; the name-set path only covers changes the watcher reported.


## Hierarchy

Built from declared `extends`/`implements` clauses only (`permits` is skipped).
Supertypes resolve by fqcn, then package match, then a unique simple name; anything
else is reported as unresolved rather than dropped. The reverse-edge graph is
memoised against the current entries array identity. There is no method-level
override matching and no call-site type inference — do not pretend otherwise in UI
copy.

## Executables

`lib/executables.js` resolves `git`: row config `gitPath` → `DSH_IDEA_GIT` → PATH
(`PATHEXT` on Windows) → known install directories. Memoised, retried once on
`ENOENT`. Never call `execFile('git', …)` directly; go through `lib/git.js`, which
uses the resolver, hardens the environment (`GIT_TERMINAL_PROMPT=0`,
`GIT_OPTIONAL_LOCKS=0`, `GIT_PAGER=cat`, `LC_ALL=C.UTF-8`) and reports
`IDEA_GIT_MISSING` with a fix hint.

## Browser half

- Everything mounts through `ctx.slots`, `ctx.sidebarRightTabs`, `ctx.sidebarRight`
  and `ctx.shortcuts`, each inside `ctx.effect` so disabling the plugin leaves
  nothing behind.
- Shortcuts fan out through request channels. If a shortcut can open a closed tab,
  the channel sets `pending` and the panel catches up on mount — never assume a
  mounted listener exists.
- Styling comes from the theme tokens (`--dsw-alias-*`, `--ds-font-*`) and the
  `styles` table in `client.js`, plus one scoped
  `<style data-dsh-idea-plugin="scroll">` injected in `apply()` and removed on
  dispose (the scrollbar skin — a browser bar needs `::-webkit-scrollbar`, which
  inline styles cannot express; its greys are literal `rgba` so the bars stay
  neutral in both themes). The panel follows light and dark themes and a narrow
  sidebar.
- Keyboard paths are part of the contract: `↑/↓`, `Enter`, `Esc`, header segments.
- The Files tree folds **by default**: `panelMemory.fileExpanded` holds the folders
  the user *opened* (a `Set`, keyed `module|dir`), so the zero value is "everything
  shut" and a 5 000-path reply paints only its top rows. Unfold state is per
  workspace — a root change clears the set — and `FILE_EXPAND_ASK = 400` is the
  point where **Expand all** stops unfolding at once and asks with the real file
  count (`fileAsk` → `styles.pickerWrap` card). Module trees are built from paths
  relative to the module root, so the header is the root instead of repeating it.
