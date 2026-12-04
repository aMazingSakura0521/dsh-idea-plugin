# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.4.0] — 2026-12-04

### Changed

- **The Files tree starts folded**, like a project view nobody has touched. The
  panel now remembers the directories you *unfolded* instead of the ones you folded,
  so the zero state is "everything shut": a 5 000-path reply paints a few rows
  until you ask for more, instead of drawing every leaf on every keystroke. A
  different workspace starts folded again.
- **Module trees are drawn relative to their module.** The module header is the
  root, so the chain below it now compacts to `src/main/java/demo` rather than
  repeating `demo-a` as the first row inside `demo-a`.
- **Expand all asks first on a big tree.** Above 400 files the button opens a small
  question with the real count (`filesExpandAskTitle` / `filesExpandAsk` /
  `filesExpandYes` / `filesExpandNo`, both locales); cancelling changes nothing and
  the tree stays folded. Below that it expands at once, as before.

## [1.3.1] — 2026-12-04

### Fixed

- **An empty search box in the Files tree drew nothing.** Switching to
  **Directory** or **Module** with an empty query left the view on its hint, which
  reads as "this grouping is broken" — the flat list has always answered an empty
  box with the workspace, and the tree now does the same (up to the 5 000-path
  cap, with a hint that names the workspace's real file count instead of blaming a
  query nobody typed). The tree mode was additionally capped at a sentence that
  assumed a query, so a capped empty-box tree said "narrow the query"; it now says
  how much of the workspace it drew (`filesTreeWorkspaceCapped`, both locales).

## [1.3.0] — 2026-12-04

### Added

- **The Files view works like a project tree.** A **Group: List / Directory /
  Module** button switches between the flat, paged list and a tree; **Directory**
  folds matches into their directories (a chain holding one child directory is
  compacted into one row, `main/java/demo`, like IDEA's compact middle packages),
  **Module** puts one header per build module (`pom.xml`, `build.gradle`,
  `build.gradle.kts`) with its own tree and keeps files outside every module in a
  group of their own, and **Expand all** / **Collapse all** fold or unfold the
  whole view in one click. The tree draws the whole match set rather than one
  page, so a directory is never cut in half.
- `POST /index/files` accepts `paths: true` and answers `paths`, `pathsTruncated`,
  `treeLimit` and `modules` (`lib/indexer.js` `modulesOf`), with `results: []`.
  A tree clipped by the 5 000-path cap says so in the reply and in the panel
  instead of pretending the view is complete.
- `docs/TEXT-INDEX.md`: the plan for making content search both fast and exact
  (trigram inverted index, acceptance numbers, phases T1–T5) — a proposal, with
  no code changed yet.

### Changed

- The Files view remembers its group mode and its folded directories
  (`panelMemory.fileMode` / `fileCollapsed`), so returning to the panel finds the
  view the way it was left.

## [1.2.2] — 2026-12-04

### Fixed

- **A big workspace no longer reports "no matching text" for text it never read.**
  One scan is bounded by a time budget (8 s) and 300 matches, and on a 54,922-file
  repository that covered roughly 30 % of the files: a string that lives past the
  cut was simply invisible, and if the budget expired before the first hit the panel
  showed 「没有匹配的文本」 even though most of the workspace had not been read. The
  scan now reports `totalFiles`, `next` and `budgetMs`, the panel shows
  *Scanned 12000 / 54922 files* with a **Scan the rest of the workspace** button
  that resumes from `next` (20 s per continuation), and a partial scan with no hits
  says it is partial instead of claiming the text does not exist.
- **A capped file listing no longer invents a total.** When the workspace walk hits
  its 400,000-file cap there is no honest "N / N", so the strip reports the files it
  read only and offers no continue button that would send nothing.
- **A continuation belongs to the query that asked for it.** Refining or clearing
  the box while a continuation was on the wire appended the previous query's matches
  to the new list — or scanned the new query from the old cursor, silently skipping
  the files before it. The reply is now dropped unless it still belongs to the page
  on screen, and the button is disabled while a scan is running.
- **A continuation that lands while the file listing is being rebuilt no longer
  looks like a finished scan.** It answers `pending` with an empty page; folding that
  in dropped the cursor and hid the continue button. The page and its cursor now
  stay.
- **The cursor survives a refreshed listing.** The indexer replaces its file list in
  the background, so a bare index could resume at the wrong file and skip one. The
  reply carries `nextFile` and the request sends it back as `startFile`.
- **Coverage counts a file once.** A page re-reads the file the cursor points at, so
  summing the per-page `files` could report *Scanned 12 / 11*. Pages now add
  `covered`, the positions they advanced past, and the "results truncated" line
  clears once a continuation reaches the end.
- **A file that holds more hits than one page keeps says so.** The 50-match
  per-file limit was silent, so a complete-looking scan could omit the rest of a
  file. `fileCapped` is reported and the panel notes it.
- **A failed scan no longer claims a negative result.** When the request itself
  failed the empty state said "no matching text" under the error; it now says the
  scan did not finish, and a failed continuation shows its error only for the query
  that asked.
- **A capped file listing no longer prints the cap as the workspace size.** The
  strip reports what was read as soon as the listing is known to be truncated, not
  only after the walk reaches the cap, and it stays up even when a page itself
  finished — a capped listing is never "the whole workspace".
- **A clip on a single line is reported.** The per-file limit looked only at the
  lines below the one it stopped on, so a minified file with every hit on one
  physical line showed 50 rows, no notice, and a finished page. It now checks the
  rest of that line too.
- **A list that changed under the scan is never called complete.** Resuming by file
  name kept the scan inside the old list, but a file inserted *above* the cursor was
  behind every position the cursor knew and was never read — yet the pages added up
  to `totalFiles`, the strip disappeared and the panel implied a complete answer.
  The host now hashes the file list it scans (`listingId`), the request sends the one
  it last read, and a page from a different list answers `listingMoved`: the strip
  says the list changed and offers **Scan again** (a fresh scan from zero) instead of
  a cursor that means nothing against another list. The file-name anchor still keeps
  a continuation inside the list it started from, so the worst case is a re-read the
  panel deduplicates, never an unread gap.
- **A full page is not the end of the results.** Reading a continuation merged the
  running "results truncated" state, so the panel kept claiming a cut-off list (and
  printing a total that was fully on screen) after the scan had covered everything.
  The notice now describes the page it came from.
- **A failure leaves with the query that caused it.** A successful scan now clears
  the status line instead of leaving the previous error under fresh rows.

### Changed

- **The scan reads source files first.** Candidates are ordered source extensions,
  then documents and the rest, both in listing order, so a budget that runs out
  still spent itself on code. The order is deterministic, and the cursor names the
  file it stopped at, so it survives a listing that grew or shrank.
- **`/index/text` accepts `start`, `startFile` and `budgetMs`** (clamped to 1–60 s,
  default 8 s) and returns `totalFiles`, `covered`, `next`, `nextFile`, `fileCapped`
  and `budgetMs`; the panel merges continuations by `file:line:column`, so the file
  the cursor re-reads is not listed twice.
- The Text box's placeholder no longer quotes one project's log message as the
  example.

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
