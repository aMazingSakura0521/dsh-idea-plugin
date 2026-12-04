# Fast, exact content search ("find in path")

**Status:** proposal — nothing here is implemented yet. Review this before the code
changes. `docs/PERFORMANCE.md` covers the *type* index (class/file search); this
document covers the *content* index (the Text view, `/index/text`).

The question this answers: why a content search over a real workspace cannot be
made both fast and exact by tuning the scanner, and what it takes instead.

## 1. Where the current scan stands

Measured on a Java monorepo checked out under a local workspace folder —
54,922 files, 487 MB, of which 403 MB is text (52,943 files, 40,472 of them
`.java`). Measured with throwaway probes on 2026-12-04 (the numbers are recorded
in the 1.2.2 run artifacts); the reusable harness lands with T1 below.

| Fact | Number |
|---|---|
| Zero-hit page (budget 8 s) | reads 12,152–16,352 files, then stops |
| Match-capped continuation page (300 matches) | 0.46–0.66 s, ~530 files per page |
| Finishing a match-heavy query | ~100 continuation clicks, 29.3 s exhaustive |
| Hits returned per page | ≤ 300 per page (page-scoped since 1.2.2) |
| Files it cannot read (binary/UTF-16, skipped) | 1,666 on this corpus |

The scanner is already close to its ceiling: reading 403 MB takes ~0.4 s warm and
matching takes ~0.05 ms/KB, so the floor for one exhaustive pass is ~20–30 s. No
amount of concurrency or caching changes that order of magnitude: **exact and
sub-second require an index, not a faster scan.** 1.2.2 made the scan honest
(coverage strip, continuation, "the list changed under me"); it did not make it
fast, and it cannot.

## 2. What "fast and exact" means as acceptance numbers

Targets for the corpus above (they are the acceptance criteria for T2–T5):

| Dimension | Target | How it is proven |
|---|---|---|
| Literal query, p95 | ≤ 150 ms | `bench-text.mjs` over 200 queries, reported p50/p95/max |
| Exactness | every match, exact total, no duplicates | compare against a brute-force scan on the same fixture; count equality |
| Result shape | `file`, `line`, `column`, line text | unchanged from today |
| Cold index build (single thread) | ≤ 60 s | timed, background, panel stays usable |
| Incremental update after an edit | ≤ 2 s to searchable | watcher event → query returns the new line |
| Index on disk | ≤ 120 MB for this corpus | file size after build |
| Resident memory while serving | ≤ 150 MB | `process.memoryUsage().rss` delta |
| Regex queries | ≤ 500 ms when the pattern has a ≥ 3-char literal run; otherwise an honest bounded mode with progress | bench + a `mode` field in the reply |

"Exact" explicitly means: no 300-match cap, no "some files not read", no total
that is a guess. That is the part the current scanner cannot promise at any
speed.

## 3. The structural choice

Three candidate designs, judged against §2:

| Design | Query | Exact | Cost | Verdict |
|---|---|---|---|---|
| **A. Trigram inverted index over content** | intersection of posting lists, then verify candidates | yes | 66 M postings ≈ 80 MB varint, build ~35 s | **chosen** |
| B. Line-by-line word index (token dictionary) | word → lines | substring and regex need a second pass | smaller (~25 MB) but cannot answer `existed` or `订单不存在` in a string literal without scanning | rejected: wrong shape for code search |
| C. Keep scanning, add a result cache | first query slow, repeats fast | only for repeated queries | no build cost | rejected: the user's problem is the first query |

A trigram index answers *any* substring query of length ≥ 3 with the same
guarantee, which is what "find in path" is: people type a fragment of a sentence
or an identifier, not a word boundary.

## 4. Index structure

One file per workspace: `<index>/text/<hash>.bin`, plus a small JSON header.

```
header  { version, root, treeId, builtAt, fileCount, textBytes, gramCount, postingBytes, filesVersion }
files   [{ pathIndex, size, mtimeMs, bytes, offset, length }]   // path → blob slice
paths   one NUL-separated pool, referenced by offset
grams   sorted Uint32Array of trigrams (case-folded, LF-free)
offsets Uint32Array, gramCount + 1 → start of each posting list
postings varint delta-encoded file ids
```

Details that matter for correctness:

- **Grams are over case-folded text**, so a case-insensitive query is the normal
  path and a case-sensitive one filters during verification.
- **Line and column are not stored.** A candidate file is re-read (≤ 1 MiB, the
  read is fenced like every other read) and matched exactly, which yields the
  line, the column and the text the panel shows. This keeps the index small and
  removes an entire class of "the stored line drifted" bugs.
- **Postings are file ids, not positions.** Positional posting lists would triple
  the size for no benefit, because verification re-reads the file anyway.
- **A file is a unit of consistency.** Its bytes are indexed with the stamp
  (`mtimeMs`, `size`) recorded in `files`; when the stamp changes the file's
  postings are rebuilt. A query never sees half a file: the index keeps two
  generations and flips atomically.
- **Version 1 of the format ships behind a setting** (`textIndex: 'auto' | 'off'`,
  default `auto`); `off` keeps today's scanner as the fallback and as the test
  oracle.

Size and time, extrapolated from a 1,500-file sample (7.3 MB, 1.21 M distinct
grams, 86 ms/MB to build):

| Quantity | This corpus |
|---|---|
| Distinct grams | ~2.6 M |
| Postings | ~66 M |
| Postings, delta varint | ~70–95 MB |
| Gram table + offsets | ~21 MB |
| Path pool + file stamps | ~3 MB |
| Build, single thread | ~35 s + IO |
| Build, 4 workers | ~10–15 s |

## 5. Query execution

1. **Plan.** Split the needle into trigrams. Case-insensitive: fold both sides.
   A needle shorter than 3 characters cannot use the index — it answers from the
   existing scanner with a clear `mode: 'scan'`, because "a" legitimately matches
   everything.
2. **Intersect.** Rarest gram first, then `AND` the rest; a posting list is a
   sorted varint stream, so intersection is a merge of sorted arrays.
3. **Verify.** For each candidate file, re-read (from the blob in memory when it
   is still resident, else from disk) and run the real matcher to get every
   line/column. Candidates are usually a handful of files.
4. **Page.** Sort by path then position, slice, and return the exact total from
   step 3 (not an estimate).
5. **Regex.** Extract the longest literal run from the pattern (a tiny parser, no
   new dependency). With ≥ 3 characters, use it as the candidate filter and the
   regex for verification. Without one (e.g. `\w+Exception`), fall back to the
   bounded scanner over the candidate set the *file* index gives (extensions,
   path globs), reporting `mode: 'scan'` and progress rather than pretending.
6. **Concurrency and cancellation.** Requests carry a `qid`; a newer query
   supersedes an older one (an `AbortController` in the host, a generation counter
   in the panel — the pattern 1.2.2 already uses for scans).

## 6. Lifecycle

- **Build trigger:** first Text query on a workspace, or the first edit of a
  `.java`/text file, whichever comes first. The panel shows "indexing 42 %" and
  keeps the old scanner available.
- **Incremental:** the indexer's existing watcher already reports changed paths;
  a change re-indexes just that file (`mtimeMs`/`size` stamp check, no full walk).
  A `refresh` button forces a full rebuild.
- **Persistence:** written atomically (temp name + rename, like the type cache),
  loaded lazily on first use. A header mismatch (`version`, `treeId`, root) is a
  rebuild, never a silent reuse.
- **Eviction:** the same LRU as the type index (`MAX_WARM_ROOTS = 3`), plus a
  disk budget: when a workspace's index is older than 30 days and unused, it is
  deleted on startup.
- **Disposal:** the worker, timers and file handles live in `ctx.effect`, so
  disabling the plugin leaves nothing behind (invariant 4).

## 7. Phases

| Phase | Deliverable | Effort | Acceptance |
|---|---|---|---|
| **T1** | `scripts/bench-text.mjs` (corpus-agnostic: takes a root), format spec, query planner skeleton, kill-switch setting | 0.5 d | bench runs and prints the §1 numbers |
| **T2** | Trigram index builder, in-memory only; `/index/text` answers literal queries from it, exact totals; panel shows indexing progress | 1.5 d | p95 ≤ 150 ms; brute-force equality on the fixtures; UI unchanged for the user except speed |
| **T3** | Persistence, stamps, watcher-driven incremental updates, cache version + eviction | 1 d | edit → searchable ≤ 2 s; reload → no rebuild |
| **T4** | Regex and case-sensitive paths, `mode` reporting, literal-run extraction | 1 d | ≤ 500 ms for `Business.*Status`; honest `mode: 'scan'` otherwise |
| **T5** | Worker pool (`min(availableParallelism(), 4)`), progress + cancel, memory budget | 1 d | cold build ≤ 20 s; RSS ≤ 150 MB; cancelling leaves no worker |

Critical path to "fast and exact" is **T1–T2, 2 days**; the rest is durability and
edge cases. Each phase ships independently: T2 already answers every literal
query exactly, T3 makes it survive a restart, T4 covers regex.

## 8. Non-goals

- No new dependency, no native module, no external index service (invariant 6).
  `node:worker_threads`, `zlib` and typed arrays are built in.
- No per-language tokenizer: a trigram index is language-agnostic on purpose.
- No write access to the workspace; the index lives in the plugin's cache
  directory.
- Not replacing the type index (`docs/PERFORMANCE.md`); the two share the walk,
  the watcher and the root registry, not the data structure.

## 9. Risks

| Risk | Mitigation |
|---|---|
| Disk cost (~100 MB/workspace) surprises users | settings entry with the measured size, per-root, eviction after 30 days |
| A huge generated file (the 170 KB `ReNotifyService.java`) skews build time | size cap per file (1 MiB, the same as the read fence) and a skip counter |
| Binary/UTF-16 files inflate "scanned" counts today | the index lists them as `skipped`, and the panel says "N files cannot be read as text" |
| Index and disk drift apart (edit made while the plugin was off) | stamps are compared on load; any mismatch rebuilds that file |
| Two divergent skip lists (`lib/indexer.js:56` and `lib/api.js:61`; `lib/text.js` imports the indexer's) | T2 collapses them into one exported list, which is also what the index walks |
| Memory spike during build | postings are appended to a buffer and compacted per 2,000 files; peak ≈ final size × 1.4 |

## 10. Decisions this needs from you

1. **When to build:** on the first Text query (recommended — no cost for people
   who never use the view) or as soon as a workspace opens (faster first query,
   always ~35 s of CPU and ~100 MB of disk)?
2. **Regex without a literal run** (`\w+Exception`): bounded scan over the
   candidate files with progress and an honest `mode` (recommended), or refuse
   with "add at least three literal characters"?
3. **Keep the old scanner at all** once T2 lands: as the `textIndex: 'off'`
   fallback and the test oracle (recommended), or delete it?

Answer those three and T1+T2 can start; the estimate is two days to the first
version that is both fast and exact.
