# AGENTS.md — working agreement for coding agents

This repository is a DeepSeek Harness (DSH) **bundle**: a host half that runs
inside the DSH Host process and a browser half that renders in the right sidebar.
Both are plain JavaScript with JSDoc types — there is **no build step**, so what
you edit is what runs.

`CLAUDE.md` only points here; this file is the single source of truth. Edit it
whenever a convention changes, in the same commit as the change. Personal,
machine-local additions belong in `AGENTS.local.md` (gitignored) — DSH reads it
after this file.

**Scope of this document:** every agent (human-directed or autonomous) changing
code, tests, docs or packaging in this repository. Read it fully before your
first edit in a session. If a request conflicts with the invariants in §2, stop
and ask instead of working around them.

---

## 1. What this project is

| | |
|---|---|
| Package | `dsh-idea-plugin` (npm, public, MIT) |
| What it does | IDEA-style class/file search in the DSH right sidebar, plus a read-only Git explorer, recent-files list, Search Everywhere (double Shift) and Java type-hierarchy navigation |
| Runtime | DSH `>=0.2.0`, Node `>=22`, Electron desktop or the web GUI |
| Host half | `lib/` — HTTP routes, indexing with `java-parser`, Git via `execFile`, cache on disk |
| Browser half | `client.js` — React components registered through DSH slots and shortcuts |
| Dependencies | `java-parser@3.0.1` only; everything else is provided by DSH |
| Explicit non-goals | writing to repositories, method-level "find overrides", type inference from call sites, non-Java declaration indexing, telemetry |

The hardest constraint to respect: **the plugin never writes to user files or
repositories.** Search may be wrong, slow or missing a feature; it may never be
the reason a working tree changes.

---

## 2. Invariants (breaking one breaks installability or trust)

1. **Read-only.** No endpoint writes to a workspace or repository. `git` runs as
   `execFile('git', argv)` with a fixed argv — never a shell, never user text as
   `argv[0]`, only read-only subcommands (`rev-parse`, `status`, `log`, `diff`).
2. **API fence.** Every request passes `connection.requestRejection` and fails
   closed when the service is missing. No route skips the fence.
3. **Fenced file reads.** A path must be workspace-relative, resolve inside the
   root, have a text extension (415 before reading bytes), and stay within
   1 MiB / 4000 lines. Refuse absolute paths, drive letters and `..` segments.
4. **Dispose everything.** Every route, timer, watcher, listener and shortcut is
   registered inside `ctx.effect`, so disabling the plugin leaves nothing behind.
   An unregistered `/api` prefix that survives a reload is a bug.
5. **No Node in the browser half.** `client.js` must not `require`/`import`
   Harness client packages. React is the only guaranteed import; `dsh.client.external`
   would need a real build, so draw what you need yourself.
6. **No native dependencies and no new runtime dependencies** without an explicit
   maintainer decision. A clean `npm install` on an empty machine must produce a
   working plugin.
7. **The `files` list in `package.json` is a contract.** A new runtime file that is
   missing there works in a linked clone and is absent from the published tarball.
8. **Locale parity.** Every user-visible string exists in both the `zh` and `en`
   tables. Missing keys render as `undefined`, which reaches users.
9. **No secrets in the repository.** `npm-token.txt` and `.npmrc` are gitignored.
   Never print, commit, or paste a token; never echo an `.npmrc` file.
10. **Do not delete `.git`, junctions, or caches destructively.** See §12 for the
    `rmdir` rule — `Remove-Item -Recurse` on a junction can delete the real source
    tree.

---

## 3. Repository map

```
client.js                 browser half: panel, views, tabs, shortcuts, locale tables
lib/index.js              Cordis plugin entry: reads config, mounts api, preflight
lib/api.js                HTTP router under /dsh-idea-plugin/api
lib/indexer.js            Java declaration index, cache, watcher, search, hierarchy
lib/git.js                read-only Git commands
lib/executables.js        locates git (PATH, env override, known install dirs)
lib/recent.js             recent-files store (recent.json beside the index cache)
lib/preflight.js          /env/check: what this install is missing and how to fix it
cordis.patch.yml          plugin rows inserted at install time
locale/{en,zh}.json       package metadata only (title/description); UI strings live in client.js
docs/DESIGN.md            design record: why the seams are where they are
scripts/verify.mjs        host-half suite (fence, routes, indexer, hierarchy, git)
scripts/verify-client.mjs browser-half suite (registration, rendering, interactions)
scripts/verify-shortcut.mjs keybinding defaults
scripts/check-mermaid.mjs renders every README diagram through mermaid.ink
README.md / README.zh.md  user documentation (two languages, keep in sync)
CONTRIBUTING.md           contributor workflow and release steps
SECURITY.md               trust model and reporting
CHANGELOG.md              user-visible changes, Unreleased section while in progress
```

Where a change belongs: endpoint → `lib/api.js`; Git behaviour → `lib/git.js`;
matching/index/cache/hierarchy → `lib/indexer.js`; rendering → `client.js`;
plugin rows → `cordis.patch.yml`; git discovery → `lib/executables.js`.

---

## 4. Commands

```bash
npm install            # java-parser only
npm test               # host + browser + shortcut suites; must end "all checks passed"
npm run lint           # node --check on every runtime file
npm run check:docs     # renders both READMEs' mermaid blocks (needs network)
npm pack --dry-run     # what would actually ship
```

- Every suite runs without DSH: the scripts drive the real modules with fake
  `req`/`res`, a React stand-in and recorded service contexts. A suite that needs
  a running DSH or the network is a defect.
- Run all three suites **plus lint** before every commit. Run `check:docs` when
  either README changed (it is separate from `npm test` because it needs network).
- CI (`.github/workflows/test.yml`) runs lint, test and a bundle-manifest check on
  Ubuntu and Windows with Node 22 and 24. A green local run must imply green CI;
  do not write tests that depend on the developer's OS, locale or timezone.

### Local iteration against a linked clone

Which reload you need depends on the half you touched:

| Changed | To see it |
|---|---|
| `client.js`, `locale/*.json`, `icon.svg` | reload the page (menu → Reload page; `F5` does nothing in the desktop window) |
| `lib/*.js` | Settings → Plugins → disable and re-enable the row, then reload the page |
| `cordis.patch.yml`, `package.json` | remove and reinstall the row |

One profile holds one install per package name. A linked clone (`link:D:/…`) is a
directory junction with live edits; an npm install is a real directory. **Remove
first, then install** — installing over the other kind fails with `ERR_PNPM_EPERM`
because Windows will not rename onto an existing directory.

---

## 5. Architecture contracts

### 5.1 Two halves, one prefix

The browser half never touches the filesystem, Git or the index. It posts JSON to
`/dsh-idea-plugin/api/<route>` and renders the reply. Routes (all `POST`):

```
/health            /env/check        /scan
/git/status        /git/modules      /git/log        /git/diff
/index/status      /index/start      /index/search   /index/files
/index/preview     /index/file       /index/hierarchy
/recent/list       /recent/touch
```

Rules for a new route:

1. Validate the body; throw `ApiError(code, message, status)` for user mistakes
   and `GitError(code, message, status)` for Git failures. Codes are `IDEA_*` /
   `IDEA_GIT_*`, stable, and documented in the reply the panel shows.
2. Read the workspace through `resolveRoot(ctx, body)` — never trust a raw path.
3. Keep replies boringly shaped: a documented object, paging fields
   (`total/offset/limit`) on lists, and no host paths beyond what the panel shows.
4. Add a check in `scripts/verify.mjs` for success **and** for the refusal path.

### 5.2 Index and cache

- The index is per workspace root, built by parsing `.java` files with
  `java-parser` (regex fallback when the parser fails), cached under
  `%LOCALAPPDATA%\dsh-idea-plugin\index` (or `$XDG_CACHE_HOME`/`~/.cache`).
- **Any change to the entry shape or extraction semantics bumps `CACHE_VERSION`.**
  A stale cache that misses a field fails silently in the UI; a version bump
  forces the documented one-time rebuild.
- Caps are deliberate: 400,000 files, 1 MiB / 4000 lines per read, 500 hierarchy
  subtypes, 16 depth levels, 60 recent files per root, 50 roots. Raising one means
  measuring memory and latency first, and saying so in the docs.
- `fs.watch` is recursive on Windows/macOS; Linux falls back to polling. Do not
  add a second long-lived watcher.

### 5.3 Executables

`lib/executables.js` resolves `git` in this order: row config `gitPath` → env
`DSH_IDEA_GIT` → PATH (with `PATHEXT` on Windows) → known install directories
(Git for Windows, GitHub Desktop, Chocolatey, Scoop, Homebrew, Xcode, Nix…).
Resolution is memoised and retried once on `ENOENT`. Do not call
`execFile('git', …)` directly in new code — go through `lib/git.js`, which uses
the resolver and reports `IDEA_GIT_MISSING` with a fix hint.

### 5.4 Browser half

- Everything mounts through `ctx.slots`, `ctx.sidebarRightTabs`, `ctx.sidebarRight`
  and `ctx.shortcuts`, each inside `ctx.effect`.
- Shortcuts fan out through small request channels (`focusRequests`,
  `recentRequests`, `everywhereRequests`). If a shortcut can open a closed tab, it
  must set the channel's `pending` flag and the panel must catch up on mount — not
  assume a mounted listener exists.
- Theme tokens (`--dsw-alias-*`, `--ds-font-*`) and `styles` in `client.js` are the
  only styling source; the panel must follow light and dark themes.
- Keep keyboard paths working: `↑/↓`, `Enter`, `Esc`, and the header segments.

---

## 6. Coding standards

- ES modules, two-space indent, no semicolons, single quotes, trailing commas in
  multi-line literals. The surrounding file is the reference.
- JSDoc on exported functions and non-obvious state; comments explain **why**, not
  what. When a decision looks arbitrary, write the reason — that comment is the
  only place the next reader will find it.
- Name things after the domain (`hierarchy`, `recent`, `preflight`), not after the
  library. Avoid abbreviations that are not already in the codebase.
- User-facing errors state what happened and what to do; they never dump a stack
  trace or a raw path the user cannot act on.
- Logging goes through the plugin's logger with a stable prefix; never log file
  contents, tokens, or full user paths.
- No dead code, no commented-out blocks, no "TODO" without an issue reference.
- Do not reformat unrelated code. A diff should read as the change, nothing else.

---

## 7. Testing requirements

- **Every behaviour change ships with a check** in the matching suite:
  host → `scripts/verify.mjs`; browser → `scripts/verify-client.mjs`;
  keybindings → `scripts/verify-shortcut.mjs`.
- Cover the refusal path, not just the happy path: absolute paths, `..`, missing
  git, cold index, ambiguous type names, empty query.
- Tests must be deterministic: no real network, no reliance on wall-clock
  formatting, no sleep longer than the script needs, temp directories cleaned up.
- When you add a route, a slot registration or a shortcut, extend the "every
  registration is disposable" style checks — leaked registrations are invisible in
  review and fatal in production.
- Performance claims need a measurement, not a hunch. The suites print timings;
  a change that makes search noticeably slower is a defect even if tests pass.

---

## 8. Documentation requirements

- **Bilingual by default:** `README.md` and `README.zh.md` move together, in the
  same commit, with the same content. A one-sided doc change is incomplete.
- `CHANGELOG.md` gains a line under `## [Unreleased]` for anything a user can
  notice (new view, shortcut, route, behaviour change, cache rebuild).
- Mermaid: a bare `;` ends a statement even inside a label — use a comma or the
  full-width `；`, then run `npm run check:docs`.
- Layout, shortcut table and limitations sections are part of the acceptance
  criteria for a feature, not follow-up work.

---

## 9. Git and release workflow

- Branch from `main`; name it for the change (`feat/…`, `fix/…`); keep one topic
  per branch.
- Commit subjects are imperative and scoped by area: `feat: recent files view (Ctrl+E)`,
  `fix: let shortcuts reach a panel that mounts after the request`,
  `docs: describe …`. Mention user-visible effects in the body, plus how you
  verified.
- Never force-push a shared branch, never rewrite published history, never commit
  generated caches or `node_modules`.
- In this environment HTTPS push to GitHub times out; use the SSH remote
  (`origin-ssh`, `ssh://git@ssh.github.com:443/…`). PowerShell reports a
  successful `git push` on stderr with exit code 1 — confirm with
  `git ls-remote <remote> refs/heads/<branch>` instead of trusting the exit code.
- Releases are manual and go from a clean tree:
  1. `npm test`, `npm run lint`, `npm run check:docs`;
  2. bump version + `CHANGELOG.md` in one commit (`npm version patch|minor|major`);
  3. `npm pack --dry-run` and confirm every runtime file is in `files`;
  4. publish with the token from `npm-token.txt` (gitignored) via
     `--//registry.npmjs.org/:_authToken=$t` — never paste a token into a command
     that gets logged, and never commit `.npmrc`;
  5. a new package name briefly shows a `0.0.0-stage` placeholder — poll until the
     real version appears before declaring failure;
  6. verify from an empty directory with `npm i dsh-idea-plugin`.
- A published version cannot be overwritten; unpublishing is only possible within
  72 hours. When in doubt, publish a patch, not a rewrite.

---

## 10. Security and privacy

- Treat every path, query and Git argument from the browser as untrusted input.
- The panel can read any directory the user types into the root box — that is the
  design. It cannot write, so do not add a write path "just for convenience".
- Git environment is hardened (`GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`,
  `GIT_PAGER=cat`, `LC_ALL=C.UTF-8`). Keep it that way so a hung prompt cannot
  freeze the Host.
- The only persistent state is the index cache and `recent.json`; do not add
  telemetry, remote calls or a second store without an explicit decision.
- Bug reports must not contain proprietary source. Ask for a shape ("Maven
  multi-module, ~40k files"), not private paths.

---

## 11. How an agent should work here

1. **Read before you edit.** Open the file, the neighbouring code and the matching
   suite. Never overwrite a file you have not read.
2. **Plan in small steps**, and state the plan when the task spans more than one
   file. Keep the todo list current if the task has several steps.
3. **Make the smallest change that solves the problem.** No drive-by refactors,
   renames, reformatting or dependency bumps inside a feature commit.
4. **Run the suites** after each meaningful edit, not only at the end.
5. **Verify in the running GUI** when the change is visual or interactive: refresh
   the page for client changes, reload the row for host changes. Say what you saw.
6. **Report honestly.** If a test fails, a step is skipped, or a requirement was
   interpreted, say so with the evidence. Never claim a check passed without
   running it.
7. **Stop and ask** before: deleting a branch, rewriting history, publishing to
   npm, changing the `files` list in a breaking way, adding a runtime dependency,
   or any operation on `.git` / junctions beyond what §12 allows.
8. **Do not touch unrelated files** — including this one — unless the task or a
   convention change requires it.

---

## 12. Known pitfalls (each one has bitten us)

| Symptom | Cause and rule |
|---|---|
| `ERR_PNPM_EPERM … rename dsh-idea-plugin_tmp_*` | Installing over a junction. Remove the old entry first; delete a junction with `cmd /c rmdir "<profile>\node_modules\dsh-idea-plugin"` after confirming `LinkType=Junction`. **Never** `Remove-Item -Recurse`. |
| `fatal: not a git repository` although `.git` exists | The metadata directory can be emptied by a failed install that recursed through the junction. Recovery: re-add the remote, fetch, `git update-ref` the branch, `git reset --mixed` (never `checkout -f` over uncommitted work). |
| New UI field is `undefined` after upgrade | Stale index cache. Bump `CACHE_VERSION`; the panel rebuilds once. |
| Mermaid diagram renders as an error box | A `;` inside a label. Use a comma, then `npm run check:docs`. |
| PowerShell mangles an inline `node -e` script | Quotes/backticks survive poorly. Write a temp `.mjs` and run it with `$env:ELECTRON_RUN_AS_NODE='1'; & $env:DSH_NODE_EXECUTABLE <file>`. |
| A temp script in `%TEMP%` cannot import the repo | Relative specifiers resolve against `%TEMP%`. Use an absolute `file:///D:/…` URL. |
| `git push` "fails" with exit 1 | PowerShell surfaces successful push output as `NativeCommandError`. Verify with `git ls-remote`. |
| Panel stays blank after an update | Client bundle is cached by the page; reload the page (menu → Reload page). |

---

## 13. Definition of done

A change is complete only when all of these are true:

- [ ] Behaviour matches the request; refusals and edge cases handled.
- [ ] `npm test`, `npm run lint` pass; `npm run check:docs` passes if docs changed.
- [ ] New behaviour has assertions in the matching suite, including a failure path.
- [ ] Every new route/registration/shortcut is disposed on plugin disable.
- [ ] Both locale tables carry every new string; both READMEs describe the feature;
      `CHANGELOG.md` has an entry.
- [ ] The `files` list covers any new runtime file; `npm pack --dry-run` looks right.
- [ ] Verified in the running DSH GUI (client changes: page refresh; host changes:
      row reload), including a narrow sidebar width.
- [ ] Diff contains only the intended change; commit message explains why.

---

## 14. When to stop and escalate

Stop and report instead of guessing when:

- the request requires writing to a user's repository or bypassing the API fence;
- a fix needs a native dependency, a build step, or a new client package;
- the index cache format must change in a way that cannot be migrated;
- Git history, the remote state or the published package must be rewritten;
- the tests and the request disagree — say which one you believe and why.
