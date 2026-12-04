# AGENTS.md — how to work in this repository

A DeepSeek Harness (DSH) bundle: a host half in `lib/` and a browser half in
`client.js`. Plain JavaScript with JSDoc — **no build step**, what you edit is what
runs. `CLAUDE.md` points here. Personal additions go in `AGENTS.local.md`
(gitignored).

This file is injected into every turn, so it stays short and holds only the rules
that change behaviour. Reference material lives in `docs/agents/` and is read on
demand:

| You are about to… | Read first |
|---|---|
| add or change a route, the indexer, Git handling, the panel | `docs/agents/architecture.md` |
| write or fix a test | `docs/agents/testing.md` |
| write code, docs, a commit | `docs/agents/standards.md` |
| bump a version, publish, push | `docs/agents/release.md` |
| debug something that does not match the code | `docs/agents/pitfalls.md` |

---

## 1. Invariants

Breaking one of these breaks installability or the user's trust.

1. **Read-only.** No endpoint writes to a workspace or repository. `git` runs via
   `execFile` with a fixed argv and read-only subcommands only — never a shell.
2. **Fence every request.** Routes register behind `connection.requestRejection`
   and fail closed when the service is missing.
3. **Fenced reads.** Workspace-relative path, resolves inside the root, text
   extension (415 before reading), max 1 MiB / 4000 lines. Refuse absolute paths,
   drive letters, `..`.
4. **Dispose everything.** Routes, timers, watchers, listeners and shortcuts are
   registered inside `ctx.effect`; disabling the plugin must leave nothing behind.
5. **No Node in `client.js`.** No `require`/`import` of Harness client packages or
   Node built-ins. React is the only guaranteed import.
6. **No new runtime dependencies, no native dependencies** without an explicit
   maintainer decision. A clean `npm install` must yield a working plugin.
7. **`files` in `package.json` is a contract.** A runtime file missing there works
   in a linked clone and is absent from the tarball.
8. **Locale parity.** Every user-visible string exists in both `zh` and `en`;
   a missing key renders `undefined` to real users.
9. **No secrets.** `npm-token.txt` and `.npmrc` are gitignored; never print, commit
   or paste a token.
10. **No destructive deletes** of `.git`, junctions or caches. Removing a linked
    install means `rmdir` on the junction, never `Remove-Item -Recurse`.

## 2. Where things live

```
client.js                 browser half: panel, views, tabs, shortcuts, locale tables
lib/index.js              plugin entry: config, api mount, preflight
lib/api.js                router under /dsh-idea-plugin/api
lib/indexer.js            Java index, cache, watcher, search, hierarchy
lib/git.js                read-only Git commands
lib/executables.js        locates git (config → env → PATH → known dirs)
lib/recent.js             recent-files store
lib/text.js               content scan for the Text view (find in path)
lib/preflight.js          /env/check answers
scripts/verify*.mjs       the offline suites
docs/DESIGN.md            why the seams are where they are
docs/agents/*.md          the references listed above
.dsh/skills/<name>/       agent skills kept with the repo (runs/ is gitignored)
```

## 3. Commands

```bash
npm install            # java-parser only
npm test               # host + browser + shortcut suites, must end "all checks passed"
npm run lint           # node --check on every runtime file
npm run check:docs     # renders README mermaid blocks (needs network)
npm pack --dry-run     # what would actually ship
```

Run `test` + `lint` before every commit; add `check:docs` when a README changed.

Reload matrix after an edit:

| Changed | To see it |
|---|---|
| `client.js`, `locale/*.json`, `icon.svg` | reload the page (menu → Reload page; `F5` is dead) |
| `lib/*.js` | disable and re-enable the plugin row, then reload the page |
| `cordis.patch.yml`, `package.json` | remove and reinstall the row |

Install a linked clone and an npm package one at a time: remove the old entry
before installing the other kind, otherwise pnpm fails with `ERR_PNPM_EPERM`.

## 4. How to execute a task

1. **Read first.** The file, its neighbours, and the suite that covers it. Never
   overwrite what you have not read.
2. **Plan small.** More than one file → state the plan, keep a todo list current.
3. **Smallest change that solves the problem.** No drive-by refactor, rename,
   reformat or dependency bump inside a feature change.
4. **Run the suites after each meaningful edit**, not only at the end.
5. **Verify in the running GUI** for anything visual or interactive (refresh the
   page for client changes, reload the row for host changes) and say what you saw.
6. **Report honestly.** A skipped step, a failing test or an interpretation goes in
   the reply with its evidence. Never claim a check passed without running it.
7. **Do not touch unrelated files**, including this one unless the task or a
   convention change requires it.

Every behaviour change ships with a check in the matching suite, including the
refusal path. Every user-visible change ships with both READMEs and a
`CHANGELOG.md` line.

## 5. Definition of done

- [ ] Behaviour matches the request; edge cases and refusals handled.
- [ ] `npm test` and `npm run lint` pass (`check:docs` if docs changed).
- [ ] New assertions cover the success and the failure path.
- [ ] New registrations are disposable; strings exist in both locales.
- [ ] Both READMEs + `CHANGELOG.md` updated; `files` list covers new runtime files.
- [ ] Verified in the GUI; diff contains only the intended change.

## 6. Stop and ask

Do not guess when:

- the request needs a write to a user's repository or a bypass of the API fence;
- a fix needs a native dependency, a build step or a new client package;
- the cache format must change in a way that cannot be migrated;
- Git history, the remote or the published package must be rewritten;
- tests and the request disagree — say which one you believe and why.
