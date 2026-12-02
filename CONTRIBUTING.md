# Contributing to dsh-idea-plugin

Thanks for taking the time to contribute. This plugin is a DSH *bundle*: a host
half that runs inside the DSH Host process and a browser half that renders in the
app. Both halves are plain JavaScript with JSDoc types — there is no build step,
so what you edit is what runs.

## Getting set up

```bash
git clone https://github.com/aMazingSakura0521/dsh-idea-plugin.git
cd dsh-idea-plugin
npm install
npm test
```

You do not need a running DSH to develop: the three suites in `scripts/` drive
the real modules with fakes.

To try a change inside DSH, link your clone into a profile (see the README's
*Install → Link it into a profile by hand*), disable and re-enable the plugin row
to reload the host half, and reload the page for the browser half.

## What to change, and where

| You want to… | Edit |
|---|---|
| add or change an HTTP endpoint | `lib/api.js` |
| change Git behaviour | `lib/git.js` |
| change matching, indexing, or caching | `lib/indexer.js` |
| change what the panel renders | `client.js` |
| change which plugin rows get inserted | `cordis.patch.yml` |

## Rules that keep the plugin installable

These are not style preferences — breaking them breaks the plugin inside DSH:

1. **The browser half must not `require` Harness client packages.** Only React is
   guaranteed. Draw everything else yourself, or declare a dependency in
   `dsh.client.external` (needs a real build).
2. **Register everything through `ctx.effect`** so disabling the plugin disposes
   it. Nothing may leak a watcher, timer, or route.
3. **Keep the API fence.** Every route must go through
   `connection.requestRejection`, and must fail closed when that service is
   missing.
4. **The plugin stays read-only.** No endpoint may write to a repository, and
   `git` is invoked as `execFile('git', argv)` — never through a shell and never
   with user text as argv[0].
5. **Do not add a native dependency.** The plugin must install with
   `npm install` on a clean machine.

## Tests are part of the change

Every behaviour change should come with an assertion in the matching suite:

- `scripts/verify.mjs` — host half (fence, routes, indexer, file reader, git);
- `scripts/verify-client.mjs` — browser half (registration, rendering, interactions);
- `scripts/verify-shortcut.mjs` — keybinding defaults.

`npm test` must end with `all checks passed` and exit 0.

## Documentation

The READMEs carry three Mermaid diagrams. Mermaid splits statements on both
newlines **and ASCII semicolons**, so a `;` inside a message label silently ends
the statement and the diagram fails to render with a parse error pointing at the
next line. Use a comma, or the full-width `；`, instead. GitHub renders nothing
but an error box, which is easy to miss in review:

```bash
npm run check:docs   # renders every block through mermaid.ink; needs network
```

That command is not part of `npm test` because it talks to the internet.

## Style

- ES modules, two-space indent, no semicolons, single quotes (the existing code is
  the reference).
- JSDoc on exported functions, and comments that explain *why*, not *what*.
- User-visible strings live in the `locale` tables in `client.js`; add the key to
  both `zh` and `en`.
- Colour and spacing come from DSH theme tokens (`--dsw-alias-*`, `--ds-font-*`)
  so the panel follows light and dark themes.

## Commits and pull requests

- One topic per pull request; keep diffs focused.
- Write commit subjects in the imperative mood (`add paging to file search`).
- In the PR description, say what changed, why, and how you verified it (which
  suite, and what you tried inside DSH).
- Mention screenshots for anything visual — a 360 px panel is easy to break.

## Releasing

Publishing is a manual step; merging a pull request publishes nothing.

1. Log in as someone with publish rights: `npm login`, then `npm whoami`.
2. Bump the version and the changelog in the same commit:
   `npm version patch|minor|major`, then edit `CHANGELOG.md` (the `npm version`
   commit carries the tag).
3. Check what would actually ship: `npm pack --dry-run`. The `files` list is the
   contract — `lib/`, `client.js`, `cordis.patch.yml`, `icon.svg`, `locale/`,
   `docs/`, the READMEs, `CHANGELOG.md`, `LICENSE`, `THIRD-PARTY-NOTICES.md`. A new
   runtime file that is not listed there works in a linked clone and is missing
   from the tarball, so add it to `files` in the same change.
4. Publish: `npm publish`. Unscoped packages are public; a scoped one needs
   `--access public`.
5. Verify from outside the repository: `npm view dsh-idea-plugin version`, then
   in an empty directory `npm i dsh-idea-plugin` and confirm the plugin still
   appears in DSH.
6. npmmirror syncs on its own with a delay; force it at
   `https://npmmirror.com/sync/dsh-idea-plugin` if you are in a hurry.

A published version cannot be overwritten. A bad release can be unpublished within
72 hours (`npm unpublish <name>@<version>`); afterwards only `npm deprecate`
remains. So run `npm test` and `npm pack --dry-run` before step 4.

A Chinese walkthrough of the same procedure, including the npmjs.com side (account,
email verification, 2FA, tokens) and the error table, is in
[`PUBLISHING.md`](PUBLISHING.md). That file is intentionally outside the `files`
list, so it ships with the repository but not with the package.

## Reporting bugs

Open an issue with:

- DSH version and OS;
- the panel's root directory *shape* (e.g. "Maven multi-module, ~40k files"), not
  your private paths;
- what you did, what you expected, what happened;
- any message from the panel (they carry a stable code such as `IDEA_NOT_TEXT`).

Please do not paste proprietary source code into an issue.

## License

By contributing you agree that your contribution is licensed under the MIT
license that covers this project (see `LICENSE`).
