# Known pitfalls and recoveries — agent reference

Read this when something fails in a way that does not match the code.

| Symptom | Cause and rule |
|---|---|
| `ERR_PNPM_EPERM … rename dsh-idea-plugin_tmp_*` on install | Installing over a junction. One profile holds one install per name; remove the old entry first. |
| `fatal: not a git repository` although `.git` exists | The metadata directory can be emptied by an install that recursed through a junction. See recovery below. |
| A new UI field renders `undefined` after upgrade | Stale index cache. Bump `CACHE_VERSION`; the panel rebuilds once. |
| Mermaid box renders as an error | A `;` inside a label. Use a comma, then `npm run check:docs`. |
| PowerShell mangles an inline `node -e` script | Quotes and backticks survive poorly. Write a temp `.mjs` and run `node <file>`. |
| A temp script in `%TEMP%` cannot import the repo | Relative specifiers resolve against `%TEMP%`. Use an absolute `file:///D:/…` URL. |
| `git push` "fails" with exit 1 | PowerShell reports successful push output as a `NativeCommandError`. Verify with `git ls-remote`. |
| Panel blank after an update | The page cached the client bundle; reload the page (menu → Reload page). |
| `F5` does nothing | Expected in the desktop window; use menu → Reload page. |
| `npm publish` "succeeded" but the version never appears | `... | Select-Object -First N` stops the upstream native command, killing npm mid-publish. Never pipe `npm publish`/`git push` through `-First`; use `Select-Object -Last N` or `*>&1` with a tail. |

## Removing a linked install safely

`node_modules/<pkg>` is a **directory junction** into the source tree. Confirm it
first, then remove the junction only:

```powershell
Get-Item '<profile>\node_modules\dsh-idea-plugin' | Select-Object LinkType, Target
cmd /c rmdir "<profile>\node_modules\dsh-idea-plugin"
```

**Never** `Remove-Item -Recurse` on a junction: it can follow the link and delete
the real source tree.

## Recovering an emptied `.git`

Symptom: `.git` exists but only holds `objects/`, `refs/`, `packed-refs` (no
`HEAD`, `config`, `index`). The working tree is intact.

```bash
git init
git remote add origin-ssh ssh://git@ssh.github.com:443/<owner>/<repo>.git
git fetch origin-ssh
git update-ref refs/heads/<branch> <sha of origin-ssh/<branch>>
git symbolic-ref HEAD refs/heads/<branch>
git reset --mixed            # rebuilds the index from HEAD, leaves the tree alone
```

- `git reset --mixed`, never `git checkout -f`: the latter overwrites uncommitted
  work that survived the damage.
- History is restored from the remote, so anything committed only locally is lost.
  That is the reason for pushing after each meaningful step.
- Afterwards run `git fsck --connectivity-only` and confirm `git status` shows
  only the changes you expect.
