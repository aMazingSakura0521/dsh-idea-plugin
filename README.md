# dsh-idea-plugin

**IDEA-style class and file search, plus a read-only Git explorer, in the
[DeepSeek Harness](https://github.com/deepseek-ai) right sidebar.**

IntelliJ IDEA maps "find any class by name" to `Ctrl+N`. In DeepSeek Harness that
keystroke is already the desktop's *new session*, so this plugin puts the same
gesture on **`Ctrl+Shift+N`** (`Cmd+Shift+N` on macOS): a right-side panel that
indexes your Java sources in the background, searches them the way IDEA's *symbol
chooser* does, and shows a file's diff without leaving the conversation.

- **Project-wide class search** — type a class name, a package fragment, a path
  fragment, or a camel-hump abbreviation (`COS`, `shop/order`,
  `Shop-CommerceOrder`, `billing.CommerceOrderService`). Results are ranked,
  paged, and filterable by declaration type (class / interface / enum /
  annotation).
- **Preview before you commit** — one click shows the declaration in a pane next
  to the list; double-click, `Enter`, or the context menu opens the whole file in
  its own tab, scrolled to the declaration line.
- **File search too** — the same paging and preview for *every* file in the
  project, not just Java.
- **Read-only Git** — branch, ahead/behind, staged and unstaged changes, and a
  coloured diff. Group changes by list, directory (IDEA-style path folding), or
  Maven/Gradle module; expand or collapse everything; open any changed file,
  including untracked ones, in a source tab.
- **`Ctrl+F` inside a source tab** — IDE find bar with every match highlighted,
  a current-match marker, and `Enter` / `Shift+Enter` to walk them.

The Git half never writes: no stage, no commit, no checkout, no `git` command
that mutates a repository.

## How it is put together

Two halves, one process boundary. The browser half renders and never touches the
filesystem; the host half owns every read. They talk over one authenticated
`POST` prefix on the Host's own web server, on the same origin as the page, so the
session cookie travels with `fetch` and nothing has to be kept in the client.

```mermaid
flowchart LR
  subgraph Browser["Browser half: client.js, no build step"]
    Panel["Panel: Files / Search / Git<br/>list + preview + paging"]
    FileTab["idea-file tab<br/>source viewer + Ctrl+F"]
  end

  subgraph Host["Host half: lib/, runs inside DSH"]
    API["POST /dsh-idea-plugin/api/*<br/>fence -> route -> JSON"]
    Idx["indexer.js<br/>parse, cache, watch, rank"]
    Git["git.js<br/>execFile, read-only argv"]
    Env["preflight.js<br/>what this install is missing"]
  end

  Cache[("index cache<br/>%LOCALAPPDATA%/dsh-idea-plugin/index")]
  Src[(".java and any other file<br/>under the panel root")]
  GitBin["git, located automatically"]

  Panel -- "fetch, same origin" --> API
  FileTab -- "fetch, same origin" --> API
  API --> Idx
  API --> Git
  API --> Env
  Idx <--> Cache
  Idx -- "read + fs.watch" --> Src
  Git -- "rev-parse, status, log, diff" --> GitBin
```

### One search, end to end

```mermaid
sequenceDiagram
  autonumber
  participant U as You
  participant P as Panel (browser)
  participant H as Host API
  participant I as Indexer
  participant D as Cache

  U->>P: type "Shop-CommerceOrder"
  P->>H: POST /index/search {query, offset, limit, kinds}
  H->>I: search(root, query, paging)
  I->>D: load snapshot (once per root)
  alt snapshot matches the tree
    I-->>H: ranked slice + total
  else files changed since the snapshot
    I-->>H: previous snapshot, rebuilding: true
    I->>I: rebuild in the background
    I->>D: persist when done
  end
  H-->>P: {results, total, state}
  P->>P: render list, preview the clicked declaration
  U->>P: double click or Enter
  P->>H: POST /index/file {file, line}
  H-->>P: numbered lines (at most 1 MiB, 4000 lines)
  P->>P: new idea-file tab, scrolled to the line, Ctrl+F ready
```

### Index lifecycle

IDEA does not index on the first keystroke; it indexes on project open and keeps
the index current. This plugin does the same:

```mermaid
stateDiagram-v2
  [*] --> Restoring: plugin enabled
  Restoring --> Ready: cache loaded, tree unchanged (about 0.8 s)
  Restoring --> Building: no cache, or files changed
  Ready --> Building: fs.watch event or mtime drift
  Building --> Ready: parsed, yielding every 20 files
  Building --> Ready: query during build returns the old snapshot, rebuilding
  Ready --> [*]: plugin disabled, watchers and pollers disposed
```

Each file is keyed by `mtime` plus size, so a build re-parses only what changed;
a single edit is one file, not one project.

## Requirements

Nothing else has to be installed **for the plugin itself**: its only runtime
dependency, [`java-parser`](https://github.com/jhipster/prettier-java), arrives
with it, and class parsing needs no JDK.

| | |
|---|---|
| DeepSeek Harness | desktop build with the right sidebar (`dsh-client-ui-sidebar-right`), 0.2.x |
| Node.js | 22 or newer (the Host's own runtime is used) |
| Git | any edition; the plugin locates it itself, only the Git view needs it |
| Java | **not** required; Java parsing is bundled |

The plugin row and the sidebar tab show the name **`dsh-idea-plugin`**, the
same as the npm package, so there is nothing to map between the install and the
UI.

### Where `git` comes from

A GUI host does not always inherit the `PATH` your terminal has: Git for Windows
may be installed without touching `PATH`, a desktop app started from a shortcut
can carry a stale environment, and on macOS the Xcode command line tools live
outside `/usr/bin`. Rather than believing one environment variable, the plugin
resolves the executable in four steps and stops at the first hit:

1. the row's config `gitPath` (`cordis.patch.yml`, see
   [Configuration](#configuration));
2. the `DSH_IDEA_GIT` environment variable;
3. every directory on the host's `PATH`, in order;
4. the usual install folders of the platform — `%ProgramFiles%\Git\cmd`,
   `%LOCALAPPDATA%\Programs\Git\cmd`, the git bundled with GitHub Desktop,
   Chocolatey, Scoop, `/opt/homebrew/bin`, `/usr/local/bin`,
   `/Applications/Xcode.app/.../usr/bin`, and so on.

The resolved absolute path is memoised, and a stale one (git moved or was
uninstalled between calls) is re-discovered once before the command fails. The
environment check shows the path it found, so "but git works in my terminal" is
answerable from the panel.

### Configuration

The plugin reads two optional strings from its row config:

```yaml
- id: dsh-idea-plugin
  name: "dsh-idea-plugin"
  config:
    gitPath: "C:/Program Files/Git/cmd/git.exe"
```

| Key | Meaning |
|---|---|
| `gitPath` | absolute path of the `git` executable to use, ahead of every other lookup |
| `DSH_IDEA_GIT` (env) | same thing for CI or an environment where editing the profile is awkward |

### Environment check

The panel asks the host what the install is missing as soon as it opens
(`POST /api/env/check`), and shows a dismissible banner only when something is
actually wrong:

- the parser is missing, so class search falls back to a regex scan;
- `git` cannot be found on `PATH` or in the platform's usual install folders, so
  the Git view is disabled (search is unaffected); pin it with `gitPath` or
  `DSH_IDEA_GIT` if it lives somewhere unusual;
- the cache directory is not writable, so the index rebuilds on every start;
- a Host service (`fs`, `webServer`, `connection`) is absent.

Each row names the exact command to run, for example
`winget install --id Git.Git -e --source winget`. The same report goes to the DSH
log when the plugin is enabled, so a broken environment is visible before the
panel is ever opened.

**Nothing is installed automatically.** Installing a system package from a source
browser would mean a network round trip, usually elevation, and running an
installer you did not ask for, so the plugin detects and explains instead. The one
thing it can repair for free, a missing cache directory, it creates itself.

## Install

The plugin is a Cordis *bundle*: a host half (`lib/index.js`) plus a browser half
(`client.js`). It is published on npm as `dsh-idea-plugin`; install it from there.
The local routes further down are for running your own checkout of the plugin.

### 1. From npm (recommended)

In DSH: open **Settings -> Plugins**, choose **install a third-party plugin**, and
enter the package name:

```text
dsh-idea-plugin
```

Enable the row, then reload the page (**menu -> Reload page**; the desktop window
does not respond to `F5`).

The same thing from a shell, straight into a profile:

```bash
cd ~/.dsh/profiles/desktop        # your profile directory
pnpm add dsh-idea-plugin
```

Then add `"dsh-idea-plugin"` to the `dsh.profile.bundles` array in that profile's
`package.json` (anywhere in the array) and restart DSH.

Because the host asks the registry for the version, the GitHub pre-check that can
time out never runs — this is the route to use when GitHub is unreachable. If the
public registry is slow, use a mirror:

```bash
npm config set registry https://registry.npmmirror.com
```

### 2. From a local directory (working on the plugin)

1. Clone the repository.
2. In DSH: **Settings -> Plugins -> install a third-party plugin -> from a local
   directory**, and point it at the clone.
3. Enable it and reload the page.

A linked directory ignores the `files` list, so this is also how you test a file
you have not added to `package.json` yet.

### 3. Link it into a profile by hand

```bash
git clone https://github.com/aMazingSakura0521/dsh-idea-plugin.git
cd ~/.dsh/profiles/desktop            # your profile directory
pnpm add link:$HOME/projects/dsh-idea-plugin
```

Then add `"dsh-idea-plugin"` to the `dsh.profile.bundles` array in that profile's
`package.json` (anywhere in the array) and restart DSH.

### 4. From a packed tarball

```bash
cd dsh-idea-plugin && npm pack        # produces dsh-idea-plugin-1.0.0.tgz
```

Install that tarball through the plugin manager's "from a file" option, or with
`pnpm add file:./dsh-idea-plugin-1.0.0.tgz` plus the same `dsh.profile.bundles`
entry as above.

## Usage

Open the panel with **`Ctrl+Shift+N`**, the **expand button in the conversation
title bar**, or the panel's **`+` -> "Search Java classes by name"** card.
**`Ctrl+E`** opens it straight on the recent-files list, **`Ctrl+Shift+F`** on the
text search, and a **double tap of `Shift`** opens **Search Everywhere** (IDEA's
gesture) on the merged list.

> `Ctrl+Shift+N` rather than IDEA's `Ctrl+N`: `Ctrl+N` is DSH's *new session*. In a
> browser tab, `Ctrl+Shift+N` is a private window, so use the title-bar button or
> the guide card there. `Shift` used for selecting text or for IME input never
> counts as the double tap.

### Class search

Type into the box. Matching is project-wide and ignores separators:

| You type | It finds |
|---|---|
| `CommerceOrderService` | the class with that name (exact match ranks first) |
| `shop/order` | every declaration under a `shop/order` package path |
| `Shop-CommerceOrder` | `CommerceOrder` under `.../shop/...` |
| `COS` | camel-hump initials |
| `billing.CommerceOrderService` | fully qualified input |

`Up` / `Down` move the selection, **single click previews** the declaration on the
right, **double click / `Enter` / right-click -> Open in tab** opens the file. The
chips filter by declaration type; the footer picks 50 / 100 / 200 / 500 results
per page and pages through the rest. When the current type has no match but other
types do, the panel says how many and offers to widen the filter.

The panel keeps your place: opening a file in its own tab and coming back restores
the view, the query, the type filter and the page, and paints the results it already
fetched, so nothing is asked twice. The refresh button beside the tabs forgets that
page and queries the host again, which is how a class added on disk shows up
without retyping the query.

### Search Everywhere

**Double tap `Shift`** (or the magnifier at the left of the segmented header)
merges three lists in one view: declarations, files, and recently opened files,
grouped in that order. An empty box starts from the recent list, so the gesture is
useful before typing. `Up`/`Down` walk across the groups, single click previews,
double click opens. It runs the same two in-memory queries the single views run,
side by side — no extra scan, no extra parse.

Right-click a class result for **Show implementations**.

### Files

The **Files** view searches every file in the project by name or path, with the
same preview, tab opening, and paging.

**Group: List / Directory / Module**, the button at the left of the toolbar,
switches between a flat list and a tree, the way IDEA's project view does it:

- **Directory** folds every match into the directories it lives in. A chain that
  holds nothing but one child directory is compacted into a single row
  (`src/main/java/demo`), so a deep tree starts readable. Each directory row shows
  how many matches are under it; click it to unfold or fold it again.
- **Module** puts one header row per build module — a directory holding
  `pom.xml`, `build.gradle` or `build.gradle.kts` — with its own tree underneath,
  drawn relative to the module root (no repeated module directory at the top).
  Files outside every module are not dropped; they get their own group.
- **Expand all** and **Collapse all** sit on the right of the toolbar in tree mode.
  The tree opens **folded**, like a project view nobody has touched, so a 5 000-path
  reply paints a few rows until you ask for more. When **Expand all** would unfold
  more than 400 files it asks first, with the real count — one click that draws
  thousands of rows in a single frame is a stall, not a preference.

The tree shows the whole match set rather than one page (up to 5 000 paths); if
a query is so broad that the cap clips the tree, the hint above the list says
which rows are missing instead of pretending the view is complete. **An empty box
draws the workspace itself**, the way IDEA's project view does — the list has
always answered an empty box with the files it holds, and the tree does the same,
capped at 5 000 paths with a hint that names the real total. The group mode and
the unfolded directories are remembered, so coming back to the panel finds the
view the way you left it; another workspace starts folded again.

### Text

The **Text** view (or **`Ctrl+Shift+F`**) searches **inside** files, the way
IDEA's *Find in Path* does. Type a message or a fragment — `order not found`,
`TODO`, a log line — and every file whose contents match is listed once per
matching line, grouped by file, with the line number and the matched line shown.
Double click (or `Enter`) opens the file at that line.

Two switches sit under the box: **Match case** and **Regex**. Each page is capped
at 300 matches and at a time budget (8 s by default, clamped to 1–60 s), so a
keystroke never queues behind a monorepo walk. A big workspace takes
**more than one scan**, so the list never claims to be complete when it is not:
the strip under the box reads *Scanned 12000 / 54922 files* and offers
**Scan the rest of the workspace**, which continues from the exact position the
previous scan stopped at (by file name, so a refreshed file list cannot move the
anchor) and appends what it finds — a *full page* is not the end of the results.
When nothing matches but files remain unread, the empty state says that instead
of "no matching text", and a file whose hits exceed the 50-per-file page is
called out rather than quietly shortened. If the file list changes mid-scan, the
strip says so and offers **Scan again**: a position measured against one list
promises nothing about another, and a file added above the cursor is unreachable
by index. When the file listing itself hit its cap the strip keeps saying
*Scanned N files* — no total, because there is none — even once a page looks
finished.

`node_modules`, `target`, `build`, `.git` and the other build output
directories are skipped exactly as in the index, files above 1 MiB are read up to
1 MiB, and anything whose first bytes contain a NUL byte (jars, class files,
images) is skipped as binary. Source extensions are scanned before documents,
logs and binaries, so a partial scan spends its budget on code first. Two honest
limits: the counter says how many files were *opened*, so a binary or a UTF-16
file that decodes as binary counts as scanned although it cannot match, and the
time budget is checked between batches, so one very large file can push a page
past it.

Unlike the declaration index this is a **scan, not an index**: nothing is cached,
so an edit is visible on the next query without waiting for a rebuild — and a
query costs a walk of the project. Class and file search still answer from memory.

> In a browser tab `Ctrl+Shift+F` may already be taken by the page and the binding
> is rejected; the **Text** tab always works.

### Recent files

The **Recent** view (or **`Ctrl+E`**) lists the files opened from this panel,
newest first, up to 60 per workspace. The list lives on the host (beside the
index cache), so a page reload or a cleared browser storage does not lose it.
Type to filter, `Up`/`Down` + `Enter` to open; the preview pane behaves as in
the other lists. Only files opened through the panel are recorded.

> In a browser tab `Ctrl+E` may already be taken by the page and the binding is
> rejected; the **Recent** tab always works.

### Inheritance and implementations

**Show implementations** on a class result opens a small filter box listing that
type and each implementation in the workspace. Type to narrow it (plain substring
or an abbreviation like `bdb`), then `Up`/`Down` + `Enter` or a click opens **the
chosen type's source** at its declaration line — the same destination as IDEA's
*Go To Implementation*. The right-click menu on a row of that box opens the
type's **hierarchy** tab instead: its **supertypes** (what it
`extends`/`implements`) and **every transitive subtype and implementation**,
indented by depth. A type with no implementations — or an index that is still
building — opens the hierarchy directly. Inside the tab a single click drills into
that type's own hierarchy and a double click opens its source. Types outside the
workspace (library classes) are listed as *not found in the workspace* rather than
silently dropped, and a sealed interface's `permits` list is not counted as an
`extends` clause.

The hierarchy comes from the declared `extends`/`implements` clauses the index
already parses, so it needs no language server and costs nothing at query time.
Method-level *find overrides* is not implemented: matching methods across types
without a compiler's symbol table is an approximation, and a wrong answer is
worse than none.


### Source tabs

Each opened file gets its own tab (title `File.java:42`). Inside it: `Ctrl+F`
opens the find bar, `Enter` / `Shift+Enter` step through matches, `Esc` closes it.
Right-click the header for *copy class name*, *copy FQN*, or *copy path*;
right-click a line to copy that line.

The reader is tuned for long files, not for labels: a dedicated monospace stack
(JetBrains Mono first) at 12.5px/22px, the theme's **primary** text colour, and a
solid 600 weight, because a thin grey mono is the fastest way to make Java
unreadable in a narrow sidebar. The line-number gutter is a fixed column with a
hairline separator and tabular figures, and the row under the pointer is tinted.

Scrollbars are drawn by the plugin rather than left to the host default: a 12px
lane that is always reserved, a tinted track, and a solid rounded thumb that
darkens on hover, so the right edge of a 4000-line file and the bottom edge of a
long line are both obvious. A browser that only exposes the standard
`scrollbar-width`/`scrollbar-color` properties gets a `thin` bar in the same
colours. The skin is scoped to the plugin's own scroll regions.

### Git

The **Git** view reads the repository containing the panel's root (the session's
working directory by default):

- branch, upstream, and ahead/behind;
- staged and unstaged changes, each with a file-type tile and a status letter;
- click a change for its diff; additions and deletions are drawn in the DSH
  warning colour and bold so they read on a dark theme;
- **Group by -> List / Directory / Module**, plus **Expand all** / **Collapse
  all**. *Directory* folds `src/main/java/com/example/...` into one row per
  chain; *Module* splits by Maven/Gradle module first, then folds directories;
- any changed file, tracked or untracked, opens in a source tab.

## How the index works

The index follows IDEA's model rather than a per-query grep:

1. **On enable, in the background** — the panel starts indexing without any
   confirmation prompt, so the first search is usually already warm. Roots that
   were indexed before are restored from disk (`warm()`), up to three of them.
2. **Per-file incremental** — a file's entries are reused while its `mtime` and
   size are unchanged; changed files are re-parsed one at a time.
3. **Persisted** — `<cache>/<sha1(root)>.json` keeps the declarations, and
   `roots.json` remembers which roots to warm.
4. **Live updates** — `fs.watch(root, { recursive: true })` re-parses the one file
   that changed (debounced 400 ms). Where a platform refuses recursive watching,
   it degrades to a 30 s poll instead of failing.
5. **Yielding** — the build steps aside every 20 files so the Host stays
   responsive, and a query during a rebuild returns the previous snapshot with
   `rebuilding: true` rather than blocking.

Measured on a 5,981-file / 6,347-declaration Maven module: cold build about 106 s,
second start about 0.8 s, single-file re-parse in milliseconds. A 38,588-file
project indexes in about 135 s. The file-name index is cached separately
(`<sha1(root)>.files.json`, refreshed in the background) so typing in the Files
view does not re-walk a large tree.

**A query never walks the tree.** On a 40,472-file repository a search used to list
and stat every file before scoring anything, which took 7.3–8.4 s. The index now
answers from memory (552–713 ms on that corpus) and reconciles with the filesystem
behind the answer — one walk per root, shared by every keystroke, by "Go to File"
and by "Find in path", and it runs at most once per burst. A cold workspace answers
`building` at once instead of holding the request open, and a walk that hits its
file cap or time budget merges instead of pruning, so an interrupted scan cannot
drop declarations. The numbers and the remaining phases are in
[docs/PERFORMANCE.md](docs/PERFORMANCE.md).

## Security and privacy

- **Authenticated** — every request goes through the Host's own fence,
  `connection.requestRejection`. Without that service the route **fails closed**
  (403); an unauthenticated browser session gets 401. There is no hand-rolled
  header check to forge.
- **No network** — the plugin makes no network requests at all. Everything is
  local.
- **No writes to your repositories** — `git` is invoked as
  `execFile('git', argv)` with a fixed argv array (no shell),
  `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and only the read-only
  subcommands `rev-parse`, `status`, `log`, and `diff`.
- **Fenced file reads** — every file the panel shows must be *relative to the
  workspace root* and must still resolve inside it (`..` and absolute paths are
  refused), must be a text extension (a `.jar` or `.png` is refused with 415
  before any bytes are read), and is capped at 1 MiB / 4000 lines.
- **Trust model** — the panel can read any directory you type into its root box,
  so it is as powerful as the account DSH runs as. That is deliberate: pointing it
  at a large source tree is the whole point. It cannot write.
- **What it stores** — the index caches above and the recent-files list
  (`recent.json` beside them) in `%LOCALAPPDATA%\dsh-idea-plugin\index` on Windows,
  `$XDG_CACHE_HOME` or `~/.cache` elsewhere — and nothing else.

## Limitations

- **Java declarations only** for class search (`.java`). File search covers every
  file; TypeScript / Python / C# declaration indexing is future work.
- **Text search reads files per query**, not from an index: one page is capped at
  300 matches and a time budget, a workspace bigger than that needs *Scan the rest*,
  and a pattern cannot span a line boundary. [`docs/TEXT-INDEX.md`](docs/TEXT-INDEX.md)
  is the plan for an inverted index that would make it both fast and exact; it is
  not implemented.
- The hierarchy is built from declared `extends`/`implements` clauses, so it knows
  the types your workspace contains. A supertype from a dependency is shown as
  "not found in the workspace", and method-level *find overrides* is not offered
  (without a compiler's symbol table, matching methods across types would guess).
- Files above 1 MiB or 4,000 lines are truncated in the viewer.
- The directory walk stops at 400,000 files and the panel says so.
- Indexing uses `fs.watch`, which is recursive on Windows and macOS; on Linux
  Node cannot watch recursively, so it falls back to polling.
- One workspace is warmed per Host start (the most recent session), not every
  workspace you have ever opened.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Panel is blank after an update | Reload the page: **menu -> Reload page**. The desktop window ignores `F5`. Disabling and re-enabling the plugin reloads the host half; the browser half needs the page reload. |
| `Ctrl+Shift+N` opens a private window | You are in a browser tab; use the title-bar expand button or the `+` guide card. |
| "Not a Git repository" | Point the root box at a directory inside a repository. |
| Search is slow the first time | The first index build parses every file (about 1.4 MB/s). Later starts load the cache in under a second. |
| A class you expect is missing | Check the panel's root: it indexes one project at a time. Point it at the module that contains the class. |
| An environment warning appears | The banner names the check and the command that fixes it; see [Environment check](#environment-check). |
| Want a clean slate | Stop DSH, delete `%LOCALAPPDATA%\dsh-idea-plugin\index` (or the equivalent cache path), restart. |

## Uninstall

Settings -> Plugins -> `dsh-idea-plugin` -> **Stop and remove**, then reload the
page. By hand: `pnpm remove dsh-idea-plugin` in the profile, delete the
`"dsh-idea-plugin"` entry from `dsh.profile.bundles`, and restart. The index cache
directory can be deleted afterwards.

## Development

```bash
git clone https://github.com/aMazingSakura0521/dsh-idea-plugin.git
cd dsh-idea-plugin
npm install            # java-parser only
npm test               # three offline suites: host, browser half, shortcuts
npm run lint           # node --check on every entry point
npm run check:docs     # render the README diagrams (needs network)
```

The suites need no running DSH: they drive the real modules with fake `req`/`res`
objects (host half) and a minimal React stand-in (browser half).

- `scripts/verify.mjs` — request fence, routing, `/scan`, the Git trio, the
  indexer (matching, paging, kinds, lifecycle, file search), the file reader, and
  the environment check;
- `scripts/verify-client.mjs` — the registration contract (`inject` names, tab
  types, keyed slots, locale), rendering of each view, and the interactions
  (search, preview, open tab, paging, Git grouping, `Ctrl+F`, the environment
  banner);
- `scripts/verify-shortcut.mjs` — replays DSH's own binding rules so the
  `Ctrl+Shift+N` default cannot collide with a built-in command.

Layout:

```
lib/index.js      Cordis entry: routes, warm-up, lifetime, environment check
lib/api.js        POST endpoints, fences, file reader
lib/git.js        read-only git via execFile
lib/indexer.js    Java parsing, persistence, watching, matching, file search
lib/preflight.js  environment checks (structured; the panel localises the wording)
client.js         browser half: tab types, panel, views, find bar
cordis.patch.yml  bundle patch that inserts this plugin
```

Why the index and the matcher look the way they do, including the measured
throughput of every parser option and the signals `scoreMatch` ranks on, is in
[docs/DESIGN.md](docs/DESIGN.md).

## License

[MIT](LICENSE). Bundled third-party software is listed in
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
