# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.2.0] — 2026-12-04

### Changed

- **A query no longer walks the workspace.** On a 40,472-file repository a class
  search took 7.3–8.4 s because every query listed and stat'ed every file before
  scoring. The index now answers from memory and reconciles behind the answer: the
  same query returns in 552–713 ms, a freshly started process in 844–1253 ms (178–279 ms
  of which is reading the 27 MiB cache), and the walk runs once per root in the
  background instead of once per keystroke.
- **A cold workspace answers immediately.** The first query returns
  `state: 'building'` with an empty list and the panel keeps polling, instead of
  holding the request open for the whole walk.
- **Files and Text stop walking their own trees.** "Go to File" and "Find in path"
  share one listing with the type index (the Text scan used to walk the tree a second
  time — 8.2 s on this corpus) and answer `pending` while it is being built.
- **One reconcile per root.** A burst of keystrokes, four concurrent starts, a
  watcher flush and the five-minute timer all share a single walk; the reconcile is
  registered before it starts, so concurrent callers cannot each start one.
- **A truncated walk never deletes rows.** When the walk hits its file cap or its
  time budget, the build merges instead of pruning, so an interrupted scan cannot
  drop declarations from the index; a complete walk still removes deleted files.
- **The index reports its own cost.** `stats()` exposes walks, reconciles, prunes and
  the last walk time, and the search reply now carries the query time in `ms` with
  `scanMs`/`scoreMs` instead of returning the walk time.

### Fixed

- Two writers could pick the same temporary cache name; the temp file name now
  includes a counter as well as the process id.
- `collect` retries once on `EPERM`/`EBUSY` (Windows antivirus and indexers hold
  handles briefly) instead of dropping a file from the index for a whole scan.

## [1.1.1] — 2026-12-03

### Changed

- **The source reader is legible.** 12.5px on a 22px line (was 11.5px/20px), a
  monospace stack led by JetBrains Mono, the theme's primary text colour instead of
  the secondary one, and a solid 600 weight. The line-number gutter is a fixed
  column with a hairline separator and tabular figures, and the row under the
  pointer is tinted. The preview pane on the right of every list got the same
  treatment.
- **Scrollbars are visible.** Scroll regions now carry a skin of their own: a 12px
  reserved lane where the browser draws WebKit bars (a `thin` standard-property
  fallback elsewhere), a tinted track, a solid rounded thumb with hover/active
  states, and `scrollbar-gutter: stable` so nothing reflows when a long file
  arrives. It is injected as one scoped `<style>` element (inline styles cannot
  express `::-webkit-scrollbar`), removed when the plugin is disabled, and doubles
  the class on the pseudo-elements so a host sheet cannot win the cascade by order.
- **Show implementations now opens source.** Picking a row in the filter box opens
  the chosen type's file at its declaration line, the same destination as IDEA's
  *Go To Implementation*; it no longer pushes a graph of that type. The hierarchy is
  still one right-click away: the row's context menu offers *Show implementations*
  again for the graph, plus *Open in tab* and *Copy FQCN*.
- **Coming back to the panel no longer re-runs the class search.** The last answered
  page is remembered in memory (query, type filter, page, page size, workspace), so
  remounting the panel or switching views paints the rows already fetched instead of
  asking the host again. A new refresh button at the right of the tab strip forgets
  that page and queries the host, which is how a class added on disk appears without
  retyping the query.

### Fixed

- A remembered page is reused only for the same workspace root. An empty root means
  the session's default root, not "unknown", so a page fetched from a custom root can
  no longer be painted under another one and list files it cannot open.
- The refresh button beside the tabs no longer stays disabled after a search is
  abandoned by switching views or clearing the box mid-request.
- A remembered page drops the error left by a later, failed query instead of showing
  it in the footer next to a successful list.
- The code reader's font stack really does put JetBrains Mono first, as documented.

## [1.1.0] — 2026-12-03

### Added

- **Text search** (`Ctrl+Shift+F`, IDEA's *Find in Path*): a new **Text** view that
  matches **inside** files — a message, a log line, a fragment — instead of names.
  Results are grouped per file with the line number and the matched line;
  double-click or `Enter` opens the file at that line. Two switches ride under the
  box (*Match case*, *Regex*). The scan reuses the index's skip list
  (`node_modules`, `target`, `build`, `.git`, …), reads at most 1 MiB per file,
  skips binaries by NUL-byte sniffing, and stops at 300 matches or a time budget,
  saying so in the list when it truncates. Nothing is cached: an edit shows up on
  the next query. Exposed as `POST /api/index/text` with `IDEA_BAD_QUERY` for an
  empty box and `IDEA_BAD_PATTERN` for an invalid regular expression.
- `lib/text.js` is the new host module; the `Text` tab is registered beside the
  other segments, and the panel remembers its last query and switch state like the
  other views.

## [1.0.1] — 2026-12-03

### Added

- **Search Everywhere** (double tap `Shift`): one view merging declarations, files,
  and recent files into grouped, keyboard-navigable sections with per-row preview.
  The gesture ignores Shift pressed inside text fields, with modifiers, on auto-
  repeat, and while an IME is composing. The query costs the same two in-memory
  lookups the single views make.
- **Inheritance and implementation hierarchy**: the index now records each type's
  `extends`/`implements` clauses (generics stripped, qualified names resolved via
  the simple name, `sealed` `permits` clauses excluded). A new
  `POST /api/index/hierarchy` route answers the direct supertypes, every transitive
  subtype and implementation (depth-tagged, capped at 500), and the supertypes the
  workspace could not resolve. The panel opens it from a class result's right-click
  menu in a dedicated one-per-type tab, where a click drills down and a double
  click opens the source.
- **Recent files** view (`Ctrl+E`): the files opened from the panel, newest first,
  filtered by a box with the same preview and keyboard flow as the other lists.
  The list is stored on the host beside the index cache (`recent.json`), keyed by
  workspace root, capped at 60 entries per workspace, written atomically, and
  therefore survives page reloads and cleared browser storage. Only workspace-
  relative paths are accepted; a file is recorded whenever it is opened from class
  search, file search, or the Git view.
- The index cache format moved to version 2 (supertypes); an old cache is rebuilt
  once, automatically.
- **Show implementations picker**: right-clicking a class now opens a small filter
  box listing its implementations (fuzzy-match by name, package or path) and only
  the chosen type opens a hierarchy tab. With no implementations, or while the
  index is still building, the menu keeps its old direct behaviour.
- **The panel remembers where you left off**: switching to a source tab and back
  restores the view, query, kind filter and page, and re-runs the search, instead
  of showing an empty panel.

### Changed

- The npm tarball no longer ships `docs/`: the design record and the agent
  references stay in the repository (`npm files`), which shrinks the package.

## [1.0.0] — 2026-12-02

First public release. The package ships as `dsh-idea-plugin` (renamed from
`dsh-idea-plugin` before publication) with a code-search icon; the panel and the
plugin row show that same name.

### Added

- Right-sidebar panel with three views: **Files**, **Class search**, and **Git**.
- Background Java declaration index built on enable, per-file incremental, and
  persisted between starts; `fs.watch` live updates with a polling fallback.
- IDEA-style matching across name, package, path, and camel-hump abbreviations,
  with ranking and a paging/`kinds` filter (`class` / `interface` / `enum` /
  `annotation`).
- Selection preview beside the result list; double-click or `Enter` opens the file
  in its own tab, scrolled to the declaration.
- Whole-project file search over any extension, with the same paging and preview.
- Source tab with an IDE find bar (`Ctrl+F`): all matches marked, current match
  emphasised, `Enter`/`Shift+Enter` to navigate.
- Read-only Git view: branch, upstream, ahead/behind, staged and unstaged changes,
  coloured diff, file-type tiles, and grouping by list, directory (IDEA-style path
  folding), or Maven/Gradle module, with expand/collapse all.
- `Ctrl+Shift+N` to open the panel from anywhere.
- Environment preflight (`POST /api/env/check`): the panel reports a missing
  parser, a `git` that cannot be found, an unwritable cache directory, or a
  missing Host service, each with the command that fixes it. The same report is
  logged when the plugin is enabled. Nothing is installed automatically, and the
  plugin still loads (in regex mode) when `java-parser` is absent.
- External programs are located deliberately instead of trusting `PATH`: a row
  config `gitPath`, then `DSH_IDEA_GIT`, then every `PATH` directory, then the
  platform's usual install folders (Git for Windows, GitHub Desktop, Chocolatey,
  Scoop, Homebrew, Xcode command line tools). The result is memoised and
  re-discovered once if the binary has gone stale, and the environment check
  shows the path it found.

### Security

- All endpoints require the Host's authenticated connection and fail closed
  without it.
- File reads are confined to the workspace root, limited to text extensions, and
  size-capped.
- Git runs without a shell, with prompts and optional locks disabled.
