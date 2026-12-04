# Index performance — measured baseline, correctness risks and the plan

Why typing a class name such as `BaseWixBusiness` takes the better part of ten
seconds, what the time is actually spent on, which of the obvious fixes would
silently return **wrong results**, and the phased plan.

This document is the reference for the work items P0–P4. Every number below was
measured on the machine, corpus and code in "Method", and then independently
re-audited — including the numbers that came back different (§16). Where two samples
disagree, both are shown. Section 5 lists the correctness risks that a first draft of
this plan would have introduced; they are recorded with their fix rather than quietly
folded in.

## 1. The complaint, reproduced

Corpus: the largest root the plugin has cached — a Java monorepo
(`D:\JAVA项目\20230407hotfix-backup\DF.PolyAPI`), 40,472 `.java` files in 14,386
directories, 46,365 declarations, 26.52 MiB cache (27,812,587 B, exactly 600 B/entry).

| What the user does | Wall clock |
|---|---|
| Types `BaseWixBusiness` after the panel went quiet (>5 s since the last query) | **7.3–8.4 s** |
| Types one more character within 5 s of the last query | **556–640 ms** |
| Restarts DSH and queries (cache present, fresh process) | **7.3 s** |
| Opens the panel and does nothing | a full walk starts anyway (§3.2) |

The second row is the tell: the same query costs ~13× less a second later. A search
over 46,365 in-memory rows cannot take 7.3 s; something else in front of the search is
being paid for, once per pause.

## 2. Where the time goes

| Phase | Measured | Share of a 7.3 s query |
|---|---|---|
| **Freshness walk** — `readdir` over 14,386 dirs + one `stat` per `.java` file (`collect`, `lib/indexer.js:515`, stat at `:544`) | **6,600–8,400 ms** | **89–92 %** |
| Scoring — `scoreMatch` over 46,365 entries (`lib/indexer.js:661`) | 430–810 ms | ~10 % |
| Cache load — `JSON.parse` of 26.5 MiB + `Map` of 40,472 files (`loadCache`, `lib/indexer.js:961`) | 178–279 ms | 0 on the steady-state path |
| Cache write — `JSON.stringify` 26.5 MiB (`persist`, `lib/indexer.js:977`) | 117–168 ms + write | per edit burst (§3.6) |
| AST parse, per file (`extract` at `lib/indexer.js:482`) | 6.2–9.4 ms/file (two samples, §16) | 40,472 files ⇒ **4.2–6.3 min** cold, single-threaded |
| Lexical declaration scan, per file (regex, no parser) | 0.076–0.32 ms/file | 40,472 files ⇒ **3–13 s** single-threaded |
| `readdir` only, no `stat` (`listPaths`, `lib/indexer.js:565`) | 1,785–2,400 ms | the floor of the current walk |
| `/index/text` on this corpus (`lib/text.js`) | **8,163 ms**, 2,296 files, 0 hits, `partial: true` | it hits its own 8 s budget (§3.3) |
| `/index/start` alone (fresh process) | **6,726 ms** | a second walk per panel mount (§3.2) |
| `/git/status` on a non-repo folder | **362 ms** with `setBusy(true)` | mount fan-out (§3.4) |
| Lowercase-column precompute (name/fqcn/file/words) | 59 ms for 46,365 | — |
| Substring scan over precomputed lowercase names | 1.5–6 ms | — |
| Trigram postings over names | 175 ms build, 1,033,417 postings, query 3.4–7 ms | — |

Micro-benchmarks on the same tree:

| Call | Per file |
|---|---|
| `statSync` | 32 µs |
| `stat` (async, awaited one at a time — what the code does) | 63 µs |
| `stat` (async, 8 in flight) | 22 µs |
| `readdirSync` + `statSync` per *directory* | 109 µs per directory |

So the walk is not the filesystem being slow: it is 40,472 *serially awaited* `stat`
calls (~2.5 s at 63 µs each would be the ideal, 5.4 s observed with directory I/O)
plus 14,386 `readdir` calls. The 8-in-flight row is the number to chase.

The parse is **heavy-tailed**, which matters more than the average: median 1.1 ms,
p90 11 ms, and one 170 KB file (`ReNotifyService.java`) reproducibly takes
**6.27–6.39 s on its first parse in a process** but 154 ms when re-parsed. A cold
build's wall clock is therefore dominated by a handful of pathological files, and a
build that publishes progress per file is the only way to make that invisible.

## 3. Root causes

1. **The query path awaits a full tree walk.** `search()` calls `await scan(root)`
   before it scores anything (`lib/indexer.js:1207`), and `scan()` re-walks whenever
   the last listing is older than `SCAN_TTL_MS = 5000` (`lib/indexer.js:847`,
   `:925`). The walk (7 s) is longer than the TTL (5 s), so the cache almost never
   covers the next query. The protection costs more than the thing it protects.
2. **Opening the panel starts a second walk.** `client.js:2150` posts
   `/index/start` on every mount/remount; `lib/api.js:180` awaits
   `indexer.start`, which awaits `scan` (`lib/indexer.js:1048`). Measured: 6,726 ms
   alone, and **11,332 ms concurrent with a search** versus 8,043 ms for the search
   alone — the panel's own mount is what turns a slow query into a 12 s one.
3. **The Text view walks the tree itself.** `lib/text.js:51` re-walks with its own
   copy of the skip list instead of using the listing the indexer already maintains,
   so on this corpus it spends its entire `TEXT_BUDGET_MS = 8000` budget and returns
   `partial: true` (`lib/text.js:186`). 8.2 s for a tab the user just clicked.
4. **Concurrent walks are not deduplicated.** `scan()` stores the listing only
   *after* the walk resolves (`lib/indexer.js:928-930`), so N keystrokes arriving
   during a walk start N walks. Four searches 300 ms apart produced four distinct
   walks (11.8 / 12.8 / 12.8 / 14.3 s, 15.07 s total). With a 220 ms debounce
   (`client.js:33`) a 16-character class name can start several full walks.
5. **Scoring recomputes derived strings per entry per keystroke.** `scoreMatch`
   calls `identifierWords(name)`, `identifierWords(fqcn)`, `identifierWords(file)`
   and builds three lowercased/compacted copies for *every* entry
   (`lib/indexer.js:673`, `:680-682`, `:690`) at 15.6 µs per entry, i.e. 430–810 ms
   per keystroke at this size, growing linearly with the repository.
6. **Every match is materialised and the entire match set is sorted.** `search()`
   maps all survivors to `{ entry, score }`, sorts them, then slices one page
   (`lib/indexer.js:1230-1236`); `searchFiles()` does the same for every path
   (`:1291-1305`). At 46k this is the second-largest cost; at 400k it is the
   dominant non-scoring cost and pure GC churn for a 50-row answer.
7. **The cache is a JSON blob of the whole index, rewritten on every edit burst.**
   26.5 MiB, ~600 B per declaration, because each entry repeats its package, file
   path and modifier list; load is 178–279 ms, `JSON.stringify` 117–168 ms blocking.
   The watcher schedules a full `persist` 1.5 s after the last change
   (`lib/indexer.js:1099`, `:1102-1111`), so a minute of editing rewrites 26.5 MiB
   repeatedly — and two writers can race on the same temp name
   `${file}.${pid}.tmp` (`lib/indexer.js:988`).
8. **The cold build is single-threaded and unsearchable until it finishes.** 4.2–6.3
   minutes on this tree before the first useful answer, even though a name-only index
   could be published in 3–13 s single-threaded because the lexical scan does not
   need the parser.
9. **Mount fan-out costs ~0.4 s of `busy` before anything is typed.**
   `/health`, `/env/check` (52 ms), `/index/start` (a walk), `/git/status` (362 ms
   even on a folder that is not a repo) and `/git/modules` fire on every mount
   (`client.js:1642`, `:1656`, `:1709`, `:1674`, `:2148`), and
   `lib/index.js:102-103` starts both `warm()` and `warmWorkspaces()`.
   `/index/files` additionally kicks off a background `listPaths` (1.8–2.2 s)
   whenever its 60 s listing is stale (`lib/indexer.js:881-882`).
10. **Reported timings are not the query timings.** Both the `building` branch
    (`lib/indexer.js:1224`) and the ready branch (`:1251`) return `ms: listed.ms`,
    so a 792 ms query reports `ms: 8150`; the panel footer prints that number as if
    it were the search cost (`client.js:2605-2613`).

## 4. What the review changed

The first draft (P0–P4, ~6 days) was reviewed twice: a numbers audit and a design
review against the code. Both changed the plan.

| Change | Why |
|---|---|
| **A walk may never prune the index** became an invariant of P0/P3 | `build()` prunes with `seen`, the set from the listing (`lib/indexer.js:1033`), and `collect()` silently truncates on the file cap (`:549`) or on any `readdir`/`stat` error (`:527`, `:545-547`). A backgrounded, time-boxed walk makes truncated listings routine, and each one would delete real rows **permanently** (`:1037` persists it). |
| **The candidate gate must over-admit, never under-admit** | `scoreMatch` matches in ways a prefix/word index cannot express: camel-hump initials (`lib/indexer.js:727-728`, `MFB` → `MyFooBar`), ordered character subsequence (`:731-744`), last-token `endsWith` (`:637`), and separator-free containment over **fqcn and file**, not just the name (`:682`, `:685`). A naive gate turns a 6-second query into a fast wrong answer. |
| **A per-file `stage` plus a generation counter** became part of P3 | `build()` decides "unchanged" from mtime+size only (`:1009-1017`), so a crash between the lexical and AST passes would make a half-indexed file permanently "unchanged". And `graphFor` memoises on array identity (`:1323`), so an in-place AST upgrade would serve a stale hierarchy forever. |
| **`/index/start`, `/index/text` and the mount fan-out moved into P0** | They are the same root cause (a walk on the query path) and they dominate the worst case: the panel's own mount makes a slow query a 12 s one, and the Text tab alone costs 8.2 s. |
| **P1 now precedes P2b, and P3a is deprioritised** | After P0 the only per-keystroke cost left is scoring; precomputing the columns removes it. The columnar format is about memory and the 400k ceiling, not about the 30 ms target, and the worker pool buys no interactive latency at all (the cold build is already off the query path). |
| **The estimates roughly doubled for P2/P3** | Columnar storage + migration + equivalence tests is not 1.5 days; a worker pool + progressive publish + crash resume is not 2 days. |
| **Numbers corrected after the audit** | "96 % of the time is the walk" → 89–92 %; cold build 6.3 min → 4.2–6.3 min; lexical pass 13 s → 3–13 s; cache load 190–279 → 178–279 ms; parse 9.4 → 6.2–9.4 ms/file (two samples). The memory SLO was wrong outright: today it is ~821 B/declaration, i.e. ~82 MB per 100k, already above the 60 MB the draft claimed as a target. |

Two smaller reversals: reconcile by **readdir-only name set** instead of a persisted
directory-mtime baseline (there is no baseline today, and `listPaths` is 1.8–2.2 s
versus 7 s), and **drop** `/index/suggest` — doubling the route surface to shave a
query that P1 makes ≤15 ms is a bad trade.

## 5. Correctness risks the implementation must design in

These are not "nice to have"; each one produces wrong answers or lost data if the
phase is implemented naively.

### 5.1 A truncated listing may merge, never prune

- Today: `collect()` stops at `MAX_FILES` and reports `truncated`
  (`lib/indexer.js:549`), skips unreadable directories and files with a bare
  `catch { continue }` (`:527`, `:545-547`), and `build()` filters the entry list to
  `seen` (`:1033`) then persists it (`:1037`).
- Required: prune only when the walk completed, was not truncated, and reported no
  skipped directories; otherwise treat the listing as a *merge* source (add/update
  only). P0's background reconcile and the `/index/start` path carry the same rule.
- Surface the silent skips: a `skipped` counter in `status()` (`lib/indexer.js:1264`).

### 5.2 The gate invariant

- Today `scoreMatch` has five matching tiers: exact (`:671`), prefix (`:672`),
  substring (`:675`), compact (`:683-687`), token run (`:692-709`), humps (`:727`),
  and a subsequence fallback (`:731-744`) that also scans fqcn and file
  (`:736-738`).
- Required: the candidate gate computes a **superset** — lowercased `name`, `fqcn`,
  `file`, their separator-stripped compact forms, and the hump string — and any query
  the gate cannot cover falls back to a full scan of that tier. The suite asserts
  `gated ⊇ ungated` over a fixed corpus that includes `MFB`, `BsWxBn`,
  `shop/commerceorder`, `Shop-CommerceOrder`, `AB`, and a one-character query.
- The **compact** columns (`lib/indexer.js:680-682`) are what rescue
  separator-separated queries; they are not optional.

### 5.3 Identity memos and in-place upgrades

- `graphFor` returns the cached graph while `cached.entries === state.entries`
  (`lib/indexer.js:1323`); `touch()` already relies on producing a new array
  (`:1087`). Any P3 in-place AST patch keeps the same array and freezes a stale
  hierarchy.
- Required: a monotonic `generation` on every publish (new array, new counter), the
  graph memo keyed on the counter, and a test that patches one file's supertypes and
  observes the hierarchy change.

### 5.4 Partial rows must be labelled

- A lexical row has no supertypes, nesting or modifiers; `hierarchy()` iterates
  `Array.isArray(entry.supertypes) ? entry.supertypes : []` (`lib/indexer.js:1439`)
  and answers `state: 'ready'` with an empty list, which reads as "this type extends
  nothing".
- Required: per-file `stage: 'lexical' | 'ast'` in the manifest, persisted rows keep
  their stage, replies that touch a lexical file carry `partial: true`, and the panel
  says so. This also resolves the contradiction with
  `docs/agents/architecture.md:42` (a shape change bumps `CACHE_VERSION`): P3 changes
  the shape, so it bumps it.

### 5.5 Path identity

- `cachePath()` hashes `root.toLowerCase()` (`lib/indexer.js:603`, `:857`), so
  `/x/Foo` and `/x/foo` share a file on a case-sensitive filesystem. Today
  `loadCache` compares `data.root !== root` exactly (`:966`) and rejects the wrong
  tree; a columnar header that stores only the hash loses that check.
- Required: the header stores the **verbatim root** and is compared exactly; the hash
  stays only for the file name.
- `root: ''` means "the session's workspace", resolved by `lib/api.js:333-346`.
  `search()` returns `root` only on the ready branch (`lib/indexer.js:1240`), never
  while `building` (`:1222-1225`), so the client cannot cache by root today and keys
  its remembered page on `sessionId` (`client.js:1717`). P0 always returns the
  resolved root and the client keys on it.

### 5.6 What the watcher cannot see

- `mark()` ignores a null filename and anything not ending `.java`
  (`lib/indexer.js:1124`, `:1126`), so a renamed or deleted **directory** produces no
  patch; `touch()` handles one file. The poll fallback is `POLL_MS = 30000`
  (`lib/indexer.js:922`, used at `:1140` and `:1149`).
- `mtimeMs` + `size` equality (`:1012`) misses same-second same-size writes on FAT and
  SMB; `EPERM`/`EBUSY` from antivirus or an editor lock is swallowed as "file gone"
  (`:527`, `:1026`).
- Required: reconcile on a timer even while the watcher is healthy; retry
  `EPERM`/`EBUSY` once; re-read files whose mtime is within 2 s of the walk start.

### 5.7 Three walkers, two skip lists

`collect`/`listPaths` (`lib/indexer.js:56-60`), `/scan` in `lib/api.js:61-64` (missing
`generated*`, adding `.hg/.svn/.next/coverage`) and `lib/text.js:51` do not agree, so
file counts, `/scan` and text hits can disagree today. One list, owned by the
indexer, exported — and the Text view should consume the indexer's cached listing
instead of walking (§3.3).

## 6. Target architecture

The shape IDEA itself uses, adapted to a plugin that may not add native
dependencies:

- **A manifest and an index are different things.** The manifest is
  `rel → (mtimeMs, size, stage)`; it answers "is this file changed". The index is the
  declaration rows; it answers "who is called X". Only the manifest is reconciled
  against the filesystem, and it is written on its own cadence — not on every edit
  burst.
- **No entry point on the query path may walk.** `search`, `searchFiles`, the Text
  view and `/index/start` all read the in-memory listing; freshness comes from the
  watcher (`ensureWatch` at `lib/indexer.js:1114`) plus one shared background
  reconcile per root. A stale-but-nonempty index keeps answering, which the panel
  already knows how to show (`rebuilding: true`).
- **Scoring is two-stage.** A cheap gate on precomputed lowercase columns produces
  candidates in single-digit milliseconds; the full ranking runs over those
  candidates only, and only the top k are kept.
- **The cache is columnar.** Interning + typed arrays: the same 46,365 rows in
  ~8.8 MiB (measured lower bound, 68 % smaller — §16), loaded with `readUInt32LE`
  instead of `JSON.parse`.
- **The build is parallel and progressive.** Lexical pass first (names searchable in
  seconds), AST refinement second (supertypes, nesting, modifiers), worker pool across
  cores, incremental persistence so a long build is resumable.

## 7. Phased plan

Each phase is independently shippable and leaves the plugin working. Effort is
calendar estimate for one engineer with the suites green, revised upward after the
review. **Critical path to the interactive target is P0 + P1 (≈3.5 days).** Everything
after that is about memory, the 400k ceiling and features.

### P0 — no walk on the query path; one reconcile per root

*Effort: 2 days (was 0.5 — the walk budget, the test seam, the `/index/start` and
Text dedupe, and the benchmark harness all belong here). Ships as 1.2.0.*

- `search()`/`searchFiles()` answer from memory whenever entries exist, then
  `void reconcile(root)`; hoist the `state.entries.length === 0` branch above
  `await scan` (`lib/indexer.js:1207` vs `:1221`) so even a cold start answers in
  milliseconds with `state: 'building'`.
- One in-flight reconcile per root, stored in `scans` **before** the await, and
  shared by `search`, `start`, `files` and `text` (root cause 4, 2, 3).
- `/index/start` (`lib/api.js:180`) stops awaiting a walk: it answers the current
  status and schedules a reconcile.
- The Text view consumes the indexer's listing instead of walking
  (`lib/text.js:51`), and its budget becomes a page-level deadline, not a scan of the
  whole tree.
- Reconcile by **name set**: `listPaths` (readdir only, 1.8–2.2 s) diffed against
  `state.files`; `stat` only files absent from the index, parse only those. Full
  `collect` remains the fallback when the index is empty or the watcher is missing.
- Walk budget: every walk takes an `AbortSignal` + `WALK_BUDGET_MS`, reports
  `truncated` / `skipped` / `timeout`, and a truncated or timed-out listing never
  prunes (§5.1).
- Bounded stat concurrency inside `collect` (8 in flight: 22 µs vs 63 µs) and
  retry-once on `EPERM`/`EBUSY`.
- Timer-based reconcile (5 min) plus reconcile after a watcher burst.
- Temp-file names for `persist` include a counter, not just the pid
  (`lib/indexer.js:988`), so two writers cannot clobber each other.
- Always return the resolved `root` (§5.5).
- Instrumentation, because every acceptance number below depends on it:
  `indexer.stats()` → `{ walks, reconciles, prunes, lastWalkMs, skipped }`, an
  injectable `collect` for tests, per-phase timings in the search reply (`scanMs`,
  `scoreMs` instead of `ms: listed.ms`), and a per-request id so the host can drop a
  superseded query (folded in from the old P4).
- Suspend `/git/status` and `/git/modules` until the Git view is opened (root cause
  9), and drop the duplicate `warmWorkspaces` (`lib/index.js:102-103`).

Acceptance: a warm query never walks (`stats().walks` unchanged across ten queries)
and its wall time equals today's within-TTL number, **≤ 700 ms** on this corpus with
`ms` now measuring the query; a fresh process answers **≤ 350 ms** (the 178–279 ms
cache parse dominates) with `state: 'building'`; a 16-keystroke burst runs **one**
reconcile; four concurrent searches run one walk (`watches` measured at 15.07 s
today); a truncated walk leaves the entry count unchanged; the Text tab answers from
the shared listing in ≤ 500 ms on this corpus instead of 8.2 s.

**Shipped (1.2.0), measured on the 40,472-file corpus:** warm query 552–713 ms
(p95 700, ten queries, `walks` unchanged), down from 7.3–8.4 s — that is the P0
ceiling, and P1 (§7) is what removes the remaining scoring; a fresh process with the
27 MiB cache answers in 844–1253 ms (178–279 ms of that is the cache parse, the
rest is the scoring P1 will remove); `/index/files` and `/index/text` answer
`pending` in 0–1 ms instead of walking 1.8–2.4 s and 8.2 s; one reconcile per root
under a 16-keystroke burst and four concurrent starts (mutation-probed: removing the
single-flight makes those two checks fail). Four deviations from the text above were
taken deliberately: the per-request `qid` was dropped (each keystroke already runs in
its own effect and a superseded reply is discarded by its `alive` flag, so the echo
had no consumer); `warmWorkspaces` stayed (it covers the project open right now,
which `roots.json` cannot know, and single-flight makes the overlap free); the
resolved-`root` reply is returned, but the panel still keys its remembered page on
the requested root plus the session id, because crossing a session already
invalidates the page; and `/git/status` is still requested on mount — deferring it
is P4 work, and it is 362 ms on a repository, not part of this complaint.

**Before merge, two high-reasoning reviewers walked the diff** (one for semantics,
one adversarial). Six findings were real and are fixed, each with a check that fails
when the guard is reverted (mutation probes, `FAIL` lines recorded in the commit):

| Finding | Fix | Probe that fails without it |
|---|---|---|
| The name-set guard only checked `truncated`, so a **timed-out** readdir listing (`listPaths` reports that as `timedOut` with `truncated: false`) deleted live rows and persisted the loss | `completeListing(listed)` gates every merge: `truncated`, `timedOut`, `skipped > 0`; `persistFileList` stores all three so the next session rehydrates them | restoring `if (all.truncated === true)` → `FAIL a timed-out listing merges and never prunes —1 row(s), prunes 2` |
| `/index/text` dropped `listing.truncated`, so `partial` was always false | pass it through to `searchText` | the text-section check reads `partial` from the reply |
| The merged view polled on the file flag only, so a cold root's Classes group stayed empty for ever | `waiting` also honours class `building`/`rebuilding` | `FAIL the merged view retries a class half that is still building — the merged view never retried the class half (1 request(s))` |
| A failed re-poll left the spinner up for ever (`waiting` was never reset) | `waiting = false` in all three catches | covered by the existing spinner checks plus the new re-poll check |
| `addFiles` mutated the entries array in place, so `graphFor`'s identity memo served a graph missing the new types | build a new array | hierarchy checks after a name-set reconcile |
| Disabling the plugin kept the walk running and still wrote a cache | `AbortController` per reconcile, `closed` set, `forget()` aborts | `FAIL a disposed indexer writes no cache from a walk it started` |

Two smaller ones followed the review: the first reconcile after a restart is now a
full stat walk (`loadCache` sets `sinceFull`), so a rename made while the plugin was
off is seen at once; and `searchFiles` reports query time (`ms`) plus `listMs` for the
listing walk instead of claiming the walk was the query. Both walkers (`collect`,
`list`) are injectable for tests.

### P1 — precomputed scoring columns, a superset gate and top-k

*Effort: 1.5 days. Ships as 1.3.0. This is what makes typing feel instant.*

- Build the columns once per published generation: lowercased `name`, `fqcn`, `file`,
  their compact (separator-stripped) forms, the hump string, plus
  `byExactName: Map<string, number[]>` (row indices) and a sorted name array for
  prefix ranges. Measured: 59 ms for 46,365 entries, 22,420 distinct names.
- Query plan: exact → prefix range (binary search) → compact containment → substring
  → token run → humps → bounded subsequence fallback, as a **union** (§5.2), then the
  real `scoreMatch` only over the union.
- Keep the **top k** while scanning instead of materialising and sorting every match,
  with a locale-independent tie-break (`lib/indexer.js:1235`, `:1296` currently use
  `localeCompare` with no locale, so ordering can differ across machines).
- Fold the `otherKinds` probe into the first reply (today an empty filtered page
  costs a second POST, `client.js:1776-1784`).
- No trigram index: at 46k it costs 175 ms of build to beat a 6 ms scan. Gate it on
  measured p95 if a 400k corpus ever appears.

Acceptance: on a fixed 46,365-row fixture, 20 queries × 50 reps measured over HTTP in
a cold-loaded process — p95 **≤ 30 ms** including serialisation; ranking byte-identical
across a cache round-trip; `gated ⊇ ungated` on the gate corpus.

### P2a — manifest split + a single writer

*Effort: 0.5 day. Ships whenever; not on the query path, ships as 1.3.1.*

- Two files: `manifest-<hash>.json` (`rel → mtimeMs, size, stage`, ~2 MiB for 40k)
  and `index-<hash>.json` (the rows). The watcher and `touch()` write only the
  manifest; a full rebuild writes both.
- Removes the 117–168 ms `JSON.stringify` plus a 26.5 MiB write per edit burst (root
  cause 7) and stops an interrupted build from discarding a valid row set.

Acceptance: editing 20 files rewrites ≤ 3 MiB in total; no two concurrent writers; the
v2 migration fixture still loads.

### P2b — columnar cache (CACHE_VERSION 3)

*Effort: 3–4 days (was 1.5). Ships as 1.4.0. About memory and the 400k ceiling, not
about the 30 ms target.*

- Sections in one file, each with a CRC: header (magic, version, **verbatim root**,
  counts, `builtAt`, generation), string pools (directories, packages, names,
  modifier-set dictionary), typed arrays (`fileIdx`, `dirIdx`, `pkgIdx`, `nameIdx`,
  `line`, `kind`, `flags`, `nestingDepth`, per-file `stage`), supertype pairs as CSR,
  then the manifest.
- Read v2 JSON as a one-time migration source, write v3, delete the v2 file after a
  successful write.
- The load budget must include rebuilding the P1 columns (59 ms at 46k), which the
  first draft double-counted.

Acceptance: load **≤ 120 ms** including derived columns at 46k (today 178–279 ms);
file ≈ 8.8 MiB; load ≤ 400 ms at 400k; retained heap after GC ≤ 700 B/declaration
(today ~821 B, §16); a corrupted section CRC triggers a rebuild, not garbage;
`/x/Foo` and `/x/foo` keep separate caches.

### P3a — parallel AST build, same publish semantics

*Effort: 2 days. Optional; after P2. Buys no interactive latency.*

- Worker pool of `min(availableParallelism(), 8)`, batches of ~50 files, main thread
  the only writer (merge by file, no locks), one global build queue across roots so
  three workspaces cannot build at once.
- No behavioural change: publish a complete generation at the end, exactly as today.

Acceptance: 40,472 files cold ≤ 180 s on 8 cores warm-disk (from 4.2–6.3 min, whose
tail is the pathological files in §2); byte-identical entries versus the serial build on
the fixture corpus; RSS capped and reported.

### P3b — lexical-first progressive index

*Effort: 2–3 days. A feature, not a latency fix. Ships as 1.5.0.*

- Per file: lexical declarations first (`stage: 'lexical'`: name/kind/package/line at
  0.076–0.32 ms/file), published immediately so search works in seconds; the AST pass
  replaces them (`stage: 'ast'`) with supertypes, nesting and modifiers.
- Per-file `stage` in the manifest so a crash resumes instead of re-parsing (§5.4);
  `partial: true` on replies that touch a lexical file.
- Generation counter on every publish and a `graphFor` memo keyed on it (§5.3).
- Persist every ~2,000 files or 5 s.

Acceptance: 40,472 files — first searchable ≤ 5 s; full AST ≤ 180 s; a crash mid-build
then reload re-parses only unfinished files; hierarchy on a lexical file is labelled
partial, never "extends nothing".

### P4 — trust, rebuild and the SLO harness

*Effort: 1 day. Ships as 1.5.1.*

- Footer and `status` show `builtAt`, files, declarations, failed, `skipped` and the
  per-phase timings — today the footer prints the walk time as the query time
  (`client.js:2605-2613` reading `lib/indexer.js:1251`).
- A visible "rebuild index" action with the cache path, so a user can force a rebuild
  without deleting a hash-named file.
- `scripts/bench-index.mjs`: a synthetic 5k/50k-file fixture that prints the table in
  §2 and exits non-zero when a budget regresses; wired into `npm test` behind
  `PARSE_BUDGET=1` so CI stays fast but the numbers stay honest.
- The remaining mount fan-out work (§3.9) once `/index/start` no longer walks.

Acceptance: a 16-keystroke burst issues ≤ 2 host queries end to end; the footer shows
four distinct timings; the benchmark reports per-phase numbers.

## 8. Ranked wins (gain per risk)

| # | Win | Gain | Risk | Phase |
|---|---|---|---|---|
| 1 | Never await a walk; one reconcile per root | 7.3 s → ~0.6 s | low | P0 |
| 2 | Dedupe `/index/start`, `/index/files`, Text onto that listing | removes the 11.3 s worst case and the 8.2 s tab | low | P0 |
| 3 | Reconcile by name-set diff, not a stat walk | 7 s → ~2 s per reconcile | low | P0 |
| 4 | Bounded stat concurrency + `EPERM` retry | 2–3× on the walk, survivable on SMB | low | P0 |
| 5 | Precomputed columns + superset gate | 0.55 s → ~30 ms | medium (§5.2) | P1 |
| 6 | Top-k instead of materialise-then-sort | the dominant cost above ~150k | low | P1 |
| 7 | Fold `otherKinds` into the first reply | one fewer POST per empty page | low | P1 |
| 8 | Manifest split | removes a 26.5 MiB rewrite per burst | low | P2a |
| 9 | Columnar cache | 178–279 → ≤120 ms load, −68 % bytes, memory ceiling | medium (§5.5) | P2b |
| 10 | Worker pool | 4.2 min → ~1.5 min cold (AST) | medium | P3a |
| 11 | Lexical-first progressive | first answer 4.2 min → seconds | high (§5.4) | P3b |

## 9. SLOs (the numbers to hold)

| Metric | 46k declarations | 400k declarations |
|---|---|---|
| Warm query p95, after P1 | ≤ 30 ms | ≤ 150 ms |
| Warm query p95, after P0 only | ≤ 700 ms | ≤ 2 s |
| First answer after restart (fresh process, cache present) | ≤ 350 ms (`building`), ≤ 200 ms after P2b | ≤ 600 ms |
| Cold build, full AST (warm disk, 8 cores) | ≤ 180 s (P3a) | ≤ 20 min |
| First searchable (lexical, P3b) | ≤ 5 s | ≤ 30 s |
| Edit → searchable | ≤ 2 s | ≤ 2 s |
| Cache load incl. derived columns | ≤ 120 ms (P2b) | ≤ 400 ms |
| Retained heap after GC | ≤ 700 B/declaration (P2b; today ~821 B) | same, plus a hard RSS ceiling of 900 MB reported separately from `java-parser`'s ~79 MiB baseline |

## 10. Deliberately not doing

- **SQLite / LMDB / a native module.** Invariant 6 (no native dependencies) exists so
  a clean `npm install` always works; typed arrays in one file give the same load
  profile without a toolchain.
- **`mmap`.** Not available in Node without a native addon.
- **Replacing the parser.** `java-parser` gives supertypes, nesting and modifiers; the
  plan makes it *optional for first paint*, not absent.
- **A background daemon.** The plugin must leave nothing behind when disabled
  (invariant 4); an out-of-process indexer would break that contract.
- **Keeping the 5 s TTL and making the walk faster.** Even at 70 µs per file
  (synchronous `statSync`), 40,472 files is 2.8 s — two orders of magnitude above the
  SLO.
- **A persisted directory-mtime baseline** (the first draft's cheap reconcile): it
  needs a baseline that does not exist today, and the readdir name-set diff is both
  simpler and cheaper.
- **A byte-trie or a `Map<string, Uint32>` posting list.** They replace a 0.1 ms binary
  search and a well-behaved packed array with more code, not less.
- **A separate `/index/suggest` route.** It doubles the route surface for a query P1
  makes ≤ 15 ms; the client's existing debounce is enough.
- **AST-skip as a user setting.** If it is ever needed it is a derived threshold with a
  panel hint; a setting costs locale parity in both tables, both READMEs and a
  CHANGELOG line.

## 11. Tests to add

**Seam first (part of P0).** `indexer.stats()` (it does not exist today — confirmed by
grep) plus an injectable `collect`/`fs` so a walk can be made slow, truncated or
failing. Without it the "burst runs one reconcile" and "a truncated listing never
prunes" checks cannot be written: `scripts/verify.mjs` drives real `fs` and imports
`collect` directly.

**Fixtures**: 20 files / ~60 declarations for exactness, gating and migration; 2,000
files for paging, ordering and reconcile; 46,365 rows only in `bench-index.mjs`.

**`scripts/verify.mjs`** additions:

1. 16 concurrent `search()` on an uncached root ⇒ `stats().walks === 1`.
2. A truncated listing (injected `collect` returning `truncated: true`) leaves the
   entry count and the persisted file unchanged.
3. Two `/index/start` plus one `search` on one root ⇒ one walk.
4. Gate equivalence: over a 30-query corpus (incl. `MFB`, `BsWxBn`,
   `shop/commerceorder`, `Shop-CommerceOrder`, `order`), the gated result set equals
   the ungated one.
5. Determinism: build → search → `dispose()` → reload ⇒ identical ordering (catches
   `localeCompare` without a locale at `:1235` / `:1296`).
6. A checked-in v2 cache fixture (dev-only, not in `package.json#files`) loads through
   the v3 path.
7. Case-differing roots keep separate caches.
8. Delete while the watcher is down, then reconcile ⇒ 0 hits.
9. Rename across directories updates `file` and the hierarchy.
10. A corrupted section CRC ⇒ rebuild, not garbage.
11. `hierarchy` on a lexical-only file replies `partial: true`.
12. The Text view on a fixture returns from the shared listing without calling
    `collect` (`stats().walks` unchanged).

**`scripts/verify-client.mjs`** additions: one POST for a 10-keystroke burst; the
footer shows the four timings and `builtAt`; `rebuilding: true` keeps the previous rows
rendered; an empty kind filter never fires the second search; the remembered page keys
on the resolved root.

## 12. Operational limits

- **No walk has a deadline today** (`collect` takes no signal, `lib/indexer.js:515`). A
  network drive or WSL path can wedge the walk for minutes inside the Electron main
  process. P0 adds `WALK_BUDGET_MS`, an `AbortSignal`, a visible `timeout` reason and a
  kill switch that stops reconciling after two consecutive timeouts.
- **Three roots multiply memory**, and `warm()` starts every remembered root at once
  (`lib/indexer.js:1173`, capped by `MAX_WARM_ROOTS = 3` at `:835`). One global build
  queue plus a hard RSS cap; the host process is the GUI, so an OOM closes the app.
- **`skipped` is silent today** (`:527`, `:545`, `:1026`): long paths, `EACCES`, locked
  files, antivirus. Count them and show the count.
- **Trust**: `status()` already carries `builtAt` (`:1274`) but the footer ignores it
  (`client.js:2605-2613`) and `refresh` only re-runs the query
  (`client.js:2444-2453`). A user cannot prove the index is fresh or force a rebuild
  except by deleting a hash-named file.

## 13. Method

Measured on the development machine (Windows, 8 cores, 31 GB, Asia/Shanghai), Node
v24.14.0 from the DSH runtime, page cache warm (a disk-cold run would have disturbed
the machine), against the cached root above, importing the plugin's own modules so the
numbers are the ones the panel sees:

1. `collect()` / `listPaths()` timed three times each.
2. `scoreMatch` looped over the parsed cache for six representative needles, and over
   the real `search()` entry point for the end-to-end number.
3. `loadCache` timed through `createIndexer({ cacheDirectory }).status(root)`.
4. `extract()` over 120 files (this document) and 818 files (the audit) for parse
   throughput; a regex declaration scan over 400 files for the lexical pass.
5. `stat` micro-benchmarks: sync, async sequential, async 8-in-flight, and
   readdir+stat per directory.
6. Columnar size: string pools + typed-array reference widths over the real entries.
7. `/index/*` routes through a real HTTP-ish call with a fresh module instance, and
   four concurrent `search()` calls 300 ms apart for the stampede.

These are the scripts P4 turns into `scripts/bench-index.mjs`.

## 14. Migration and rollback

- P0–P1 need no cache change: ship them first, they take the query from 7.3 s to ~30 ms
  on a warm cache.
- P2a changes the file layout only (v2 JSON stays readable); rollback is a revert.
- P2b bumps `CACHE_VERSION` to 3 (`lib/indexer.js:90`) and reads v2 as a migration
  source; rollback is a version revert plus one rebuild.
- P3a keeps the P2b format. P3b adds `stage`, a shape change, so it bumps the version
  again (4) and reads 3 as a migration source.
- Every phase keeps `npm test` green and adds its own assertions from §11.

## 15. Review record

- **Design review** (correctness, missing wins, data structures, operations, tests,
  sequencing). Folded in: §5.1–§5.7 (truncation/prune, gate invariant, generation memo,
  `stage`, path identity, watcher blind spots, skip-list divergence), P2 split into
  P2a/P2b, P3 split into P3a/P3b, the walk budget, the manifest split, top-k,
  `otherKinds` folding, footer/rebuild trust work.
- **Numbers audit** (independent re-measurement, §16). Folded in: the
  `/index/start` and `/index/text` walks as root causes 2–3, the mount fan-out, the
  memory reality (821 B/declaration), the corrected shares, the corrected build and
  parse figures, and the re-ordering (P1 before P2b, P3a optional).
- **Rejected with reasons**: persisted directory-mtime baseline, word index (substring
  is a superset), byte-trie, `Uint32` posting maps, `/index/suggest`, AST-skip setting,
  `structuredClone` (never used — `lib/api.js:300` stringifies only the page).

## 16. Where the audit disagreed with this document

| Claim in the first draft | Audit result | Now |
|---|---|---|
| The walk is ~96 % of the 7.8 s query | 89–92 % (the draft's own table said 91.8 %) | "89–92 %" everywhere |
| A repeat query is 0.58 s, so the fix is 13× | correct only *within* the 5 s TTL; a fresh process is 7.32 s | both numbers shown, and the cache parse named as the fresh-process floor |
| Cold build is 6.3 min (9.41 ms/file, 120-file sample) | 4.2–4.4 min at 6.2–6.3 ms/file over 818 files; heavy tail, one 170 KB file takes 6.3 s on first parse in a process | "4.2–6.3 min", tail documented |
| Lexical pass ~13 s (0.32 ms/file) | 3.1 s at 0.076 ms/file | "3–13 s" |
| Cache load 190–279 ms, write 168 ms | 178–209 ms, 117–139 ms | ranges widened to cover both samples |
| Memory target ≤ 60 MB per 100k | already 821 B/decl ⇒ ~82 MB/100k today | SLO restated as ≤ 700 B/declaration, measured as retained heap after GC |
| The Text view was fast | 8,163 ms on this corpus, `partial: true` from the 8 s budget | root cause 3, fixed in P0 |
| Only `search` walks | `/index/start` (6.7 s), `/index/text` (8.2 s) and `/index/files` (background `listPaths`) also walk | root causes 2–3, all in P0 |
| P0 makes a warm query ≤ 30 ms by itself | after the walk is gone, scoring (430–810 ms) is all that remains | P0 ≤ 700 ms (the measured within-TTL number), P1 ≤ 30 ms |
| Columnar size −68 % | arithmetic holds, but it is a **lower bound** (supertypes costed at 24 B with no string bytes, no offsets, fqcn reconstructed, 5,975 nested types ignored) | labelled a lower bound |
