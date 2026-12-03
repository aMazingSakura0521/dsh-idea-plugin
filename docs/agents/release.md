# Release and Git workflow — agent reference

Read this before pushing, bumping a version or publishing.

## Branch and push

- Branch from `main`, one topic per branch (`feat/…`, `fix/…`, `docs/…`).
- Never force-push a shared branch, never rewrite published history, never commit
  `node_modules` or generated caches.
- In this environment HTTPS to GitHub times out; push over the SSH remote:

  ```bash
  git push origin-ssh <branch>
  git ls-remote origin-ssh refs/heads/<branch>   # confirm the head
  ```

  PowerShell surfaces a *successful* push as stderr with exit code 1. Do not trust
  the exit code; compare the remote head instead.

## Release checklist

Publish from a clean tree, in this order:

1. `npm test`, `npm run lint`, `npm run check:docs`.
2. Bump the version and write the `CHANGELOG.md` entry in one commit
   (`npm version patch|minor|major`).
3. `npm pack --dry-run` — confirm every runtime file is listed in `files`.
4. Publish with the token from `npm-token.txt` (gitignored), never printing it:

   ```bash
   $t = (Get-Content 'npm-token.txt' -Raw).Trim()
   npm publish --//registry.npmjs.org/:_authToken=$t
   ```

   Never commit `.npmrc`; never paste a token into a command that gets logged.
5. A brand-new package name briefly exposes a `0.0.0-stage` placeholder. Poll
   `npm view <pkg> version` until the real version appears before declaring
   failure; the placeholder stays in the version list harmlessly.
6. Verify from an empty directory: `npm i <pkg>` and run the plugin's
   `/env/check` path against one real workspace.

## Version policy

- A published version can never be overwritten; unpublishing is only possible
  within 72 hours. When in doubt, ship a patch, not a rewrite.
- A cache-format change (new `CACHE_VERSION`) is a user-visible cost — mention the
  one-time rebuild in the changelog entry.

## After installing an update

- Client changes need a page reload; host changes need the plugin row disabled and
  re-enabled; `cordis.patch.yml`/`package.json` changes need a reinstall.
- Remove before switching between a linked clone and an npm install (see
  `pitfalls.md`: `ERR_PNPM_EPERM`).
