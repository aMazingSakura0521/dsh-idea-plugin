# Testing — agent reference

Read this before writing or changing a check.

## Suites

| Script | Covers | Run |
|---|---|---|
| `scripts/verify.mjs` | host half: request fence, every route, indexer matching/paging/kinds/lifecycle, hierarchy, recent store, Git, file reads, env preflight | `npm test` |
| `scripts/verify-client.mjs` | browser half: registration contract, every view, previews, tab opening, paging, Git grouping, `Ctrl+F` find, double Shift, hierarchy tab, env banner | `npm test` |
| `scripts/verify-shortcut.mjs` | keybinding defaults for every platform | `npm test` |
| `scripts/check-mermaid.mjs` | renders both READMEs' diagrams through mermaid.ink | `npm run check:docs` (needs network) |

All suites run without DSH: real modules are driven with fake `req`/`res`, a React
stand-in and recorded service contexts. A suite that needs a running DSH or the
network is a defect.

## Rules

- **Every behaviour change ships with a check** in the matching suite. A feature
  without an assertion is unfinished, not "tested manually".
- Cover the refusal path: absolute paths, `..`, missing git, cold index, ambiguous
  type names, empty query, oversized file.
- Tests must be deterministic: no real network, no wall-clock formatting, no sleep
  longer than the script needs, temp directories cleaned up.
- New route / slot registration / shortcut → extend the "every registration is
  disposable" style checks. Leaked registrations are invisible in review and fatal
  in production.
- Performance claims need a measurement. The suites print timings; a change that
  makes search noticeably slower is a defect even when the tests pass.
- CI runs lint, test and a bundle-manifest check on Ubuntu and Windows with Node
  22 and 24. A green local run must imply green CI: no OS-, locale- or
  timezone-dependent assertions.

## Adding a host check (`scripts/verify.mjs`)

Use the existing shapes: build a fake context with `ctx.fs` and
`ctx.webServer.register`, create the indexer with a temp `cacheDirectory`, fire
requests through `createApi`, and assert on the parsed reply plus `status`. Fixture
workspaces are plain directories written into a temp folder.

## Adding a browser check (`scripts/verify-client.mjs`)

The harness provides:

- a React stand-in (`useState/useEffect/useMemo/useRef`) with per-instance hooks,
  effects and cleanups; `mount()` returns `dispose`, and `disposeAll()` tears down
  every live instance;
- `record` — registered tabs, slots, shortcuts and effects (`record.shortcuts` is
  the first command, `record.shortcutList` has them all);
- `replies` — route → JSON reply the fake `post` resolves with;
- `dispatchKey(init)` and a recorded `windowListeners` map for synthetic keyboard;
- DOM helpers (`nodes`, `text`, `button`), plus `settle()` to flush effects and
  pending timers.

Name the check as a sentence describing the user-visible outcome, and assert on
that outcome (visible text, selected view, request body) rather than internals.
