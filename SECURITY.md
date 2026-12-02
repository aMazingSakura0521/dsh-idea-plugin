# Security policy

## What this plugin can do

`dsh-idea-plugin` runs inside your DSH Host process with the permissions of your
user account. Being explicit about that is more useful than a promise:

- It **reads files** under the directory you point the panel at (the root box, or
  the session's working directory). Reads are confined to that root, restricted
  to text extensions, and capped at 1 MiB / 4000 lines per request.
- It **runs read-only git commands** (`rev-parse`, `status`, `log`, `diff`) via
  `execFile` with a fixed argv array — no shell, no user text as a command.
- It **makes no network requests** and sends no telemetry.
- It **writes** only its own index cache under the OS cache directory
  (`%LOCALAPPDATA%\dsh-idea-plugin\index` on Windows,
  `$XDG_CACHE_HOME`/`~/.cache` elsewhere).

It does not write to repositories, execute build tools, or install anything.

## The request fence

All HTTP endpoints live under `/dsh-idea-plugin/api` and refuse every request that
the Host's own `connection.requestRejection` does not accept. When that service
is absent the route **fails closed** with 403: hand-rolled header checks are
forgeable by any local process, so no request is served without it.

## Supported versions

Security fixes land on the latest released minor version. If you are running a
clone, pull `main`.

## Reporting a vulnerability

Please **do not open a public issue** for a vulnerability.

- Use GitHub's *Report a vulnerability* (Security → Advisories → *Report a
  vulnerability*) on this repository, or
- email the maintainers listed in `package.json`'s `author` field.

Include the version, your OS, a description of the impact, and the smallest
reproduction you can manage. We aim to acknowledge within a few days and to ship
a fix or a mitigation note as soon as we can. Please give us a reasonable window
before publishing details.

## Out of scope

- Anything that requires an already-compromised local account (the plugin's
  capability is exactly that account's capability).
- Reading files you deliberately pointed the panel at.
- Denial of service from indexing an enormous tree — bounded by design (400,000
  files, per-file limits), but a slow first index is expected behaviour.
