# Design notes

Why the plugin is built the way it is. If you are about to change the indexer or
the matcher, read this first — most of the odd-looking choices are load-bearing.

## Why not use DSH's `lsp` tool?

DSH already ships an LSP seam (`ctx.lsp`) with `goToDefinition`,
`findReferences`, `goToImplementation`, and `hover`. It is excellent for what it
does, but it is the wrong tool for an IDEA-style symbol chooser:

- the seam exposes **exactly four operations** and no JSON-RPC escape hatch, so
  `workspace/symbol` — the LSP request behind IDEA's `Ctrl+N` chooser — is not reachable;
- it needs a language server *installed and configured*, which for Java means a
  JDK plus a server distribution (hundreds of MB) per user;
- it answers about one symbol at a time, not "rank every class in the project by
  my typed prefix".

So the panel keeps its own index. `dsh-ide` made the same call for navigation: its
`lib/host/definition.js` says outright that there is no language server and the
jump is a bounded textual search. That is fine for "go to definition", hopeless
for "find class by name".

## Why `java-parser`

The parser must run inside the Host's JavaScript runtime, install with
`npm install` on a clean machine, and add no native module. The candidates, with
real footprint and measured throughput on a 38.6 MB / 2,682-file slice of the JDK
sources:

| Option | Footprint | Throughput | Verdict |
|---|---|---|---|
| `java-parser` (JavaCC grammar in JS) | **257 KB** | **1.9 MB/s** | chosen |
| `tree-sitter-java` + `web-tree-sitter` | 4.7 MB + 6.2 MB | fast, native/WASM | rejected: WASM load and a second runtime |
| `tree-sitter-wasms` bundle | 51.8 MB | — | rejected: size |
| `@vscode/tree-sitter-wasm` | 22.1 MB | — | rejected: size |
| `java-ast` | 905 KB | — | rejected: older grammar, same idea |
| `@ast-grep/napi` | native per platform | 3.4 MB/s | rejected: `Lang` has no Java |
| `ast-grep` CLI | 54 MB per platform | 6.4 MB/s | rejected: user must download a binary |

1.9 MB/s sounds slow next to a CLI, but it is not on the critical path: the build
runs in the background, is per-file incremental, and is persisted. A 6,000-file
module takes ~106 s once; every later start is under a second. Paying 54 MB and an
install step to make a one-time cost 3× faster is the wrong trade for a plugin
that should work the moment it is enabled.

One file in the JDK sources (`FdLibm.java`) does not parse; a failure degrades to
a regex pass over that file rather than dropping it.

## Index model

IDEA's shape, at a size that fits a single Node process:

- **Files are the unit of incrementality** — a file's declarations are reused
  while `(mtime, size)` are unchanged.
- **Persist, or pay forever** — `<cache>/<sha1(root)>.json` holds declarations;
  `roots.json` remembers the last three roots so `warm()` can restore them.
- **One parser pass in the background** — started when the plugin is enabled,
  yielding every 20 files so the Host stays responsive.
- **`fs.watch` for the delta** — a changed `.java` re-parses alone. Recursive
  watching is Windows/macOS only; elsewhere it degrades to a 30 s poll.
- **Never block a query** — if a rebuild is in flight, `search()` ranks the
  previous snapshot and flags `rebuilding: true`.

Declarations are extracted from the java-parser CST rather than the token stream,
but the CST is idiosyncratic: a method name is an *anonymous terminal* under
`methodDeclarator` (its `image`, not an `Identifier`), a class name sits under
`typeIdentifier` whose own `image` is undefined (the text is on its child token),
and a body may be nested inside `normalClassDeclaration` rather than on the
declaration node. `lib/indexer.js` documents each of these where it handles them.

Only four kinds are indexed for search: class, interface, enum, and annotation
(`@interface`). Methods and fields are deliberately out of scope — a symbol
chooser that returns 50 overloads is worse than none.

## Matching

A user typing `Shop-CommerceOrder` means "the `CommerceOrder` under a shop
path". Plain substring matching cannot express that, so `scoreMatch` scores in
layers and returns the best:

| Signal | Score |
|---|---|
| exact simple name | 1000 |
| simple-name prefix | 900 − distance |
| simple-name word-boundary / plain contains | 820 / 760 |
| compact contains (separators stripped) | 800 / 790 |
| token words in sequence | 700 ± |
| compact token sequence | 680 ± |
| camel-hump initials | 650 − gaps |
| ordered character subsequence | 500 − gaps |
| FQN / path contains | 400 / 380 |

Path-qualified input is handled by treating the query as tokens and requiring them
in order across `name + fqcn + path`, which is why `shop/order`,
`Shop-CommerceOrder`, and `shop commerceorder` all resolve.

File search is a separate, cheaper matcher (`scoreFileMatch`) with a gate in front:
the first query character must appear in the compacted path, so typing does not
cost a full scan of 400,000 entries.

## The Git half

Read-only by construction: `execFile(gitBinary, argv)` with a fixed argv array, no
shell, `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and only `rev-parse`,
`status`, `log`, `diff`. Status uses `--porcelain=v2 --branch
--untracked-files=all` so a brand-new directory lists its files instead of
collapsing into one `dir/` row — the panel needs the file, not the folder.

`gitBinary` comes from `lib/executables.js`, which resolves the program rather
than trusting `PATH`: the row config `gitPath`, then `DSH_IDEA_GIT`, then every
`PATH` directory, then the platform's install folders (Git for Windows, GitHub
Desktop's bundled git, Chocolatey, Scoop, Homebrew, MacPorts, Xcode command line
tools, Nix profiles). A GUI host frequently has a `PATH` that predates the Git
install, and "it works in my terminal" is not a diagnosis — so the plan is
ordered, the first hit is memoised, and a stale hit (binary moved or uninstalled)
triggers one cache clear before the command is reported as missing. The same
resolver feeds the environment check, which is why the panel can print the
absolute path it chose.

Grouping is computed in the browser from the flat change list: *Directory* folds
chains of single-child directories into one row (so `src/main/java/com/….` is one
line in a 360 px panel), *Module* splits on Maven/Gradle module markers first.

## Rejected alternatives

- **A language server** — see above; too heavy, and `workspace/symbol` is not
  exposed anyway.
- **`git grep` per keystroke** — no ranking, no declaration kinds, no paging, and
  it re-reads the tree on every query.
- **A prebuilt SCIP/LSIF index** — needs a build step and a JDK at install time.
- **Storing a full AST** — the cache would grow to hundreds of megabytes; the
  four-field declaration record plus `(mtime, size)` is enough.
- **A root whitelist** — the panel is meant to be pointed at any project you
  trust, so the fence is "inside the root you chose", not "inside one fixed root".
