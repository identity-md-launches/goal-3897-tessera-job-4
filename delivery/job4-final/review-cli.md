# Independent review of frozen commit F — Tessera Job 4 (`inspect` CLI, docs, tests)

## Declaration

I wrote no part of F: no source, test, documentation, fixture change or commit message. My only contact with F was to reproduce it mechanically from the published inputs, exactly as instructed (overlay, one fixture replay, commit-object rewrite), and then to read and run it. Nothing in F was edited, and F was never pushed.

**Verdict:** no Critical or High findings. One Medium and seven Low findings, none of which changes stored data or discloses connection details. Two things are not established by this review: `TESSERA_STRICT_RUNTIME=1 npm run check` exited 1 here (1229 of 1230 passed; the one failure is a Node native abort in an unchanged test that also aborts on the base commit), and no live PostgreSQL run was possible.

## Identity

| Item | Value | Checked |
|---|---|---|
| Base commit | `6edf37569d49f2f3fce18c3f9250a36b40b52e55` | fetched from `https://github.com/khaed1/Tessera` |
| Base tree | `e75c05e7d82a05134905843a507532f90ca0eef7` | `git rev-parse FETCH_HEAD^{tree}` |
| Goal trunk | `6e069303deed3742f26bb7e4c871a4948e09c398`, tree `0db3e388e7be0c7edae4a24f197d46d2efb97967` | local checkout and `git ls-remote` (HEAD and `refs/heads/main`) |
| Trunk paths outside `delivery/` | 28 | `git ls-files` |
| Replayed fixture blob | `dda5576a8d7f57e7a00f6a4b2abdcb164e5fec2f` | each string occurred exactly once; `git hash-object` |
| Staged paths / tree | 29 / `447d2c2f4d21cdcaffdc95ce9b64928254f7ab3a` | `git write-tree` |
| `delivery/job4/SHA256SUMS` | bundle and patch both `OK` | `sha256sum -c` |
| Bundle `refs/heads/job4` | `351c5de4f2144a3786ded594c7c554facaae0285` | `git rev-parse FETCH_HEAD` |
| **F commit** | `4e5fe678f63626b99fc10d405aeb4aab93f8c8ca` | `git hash-object -t commit -w --stdin` after the two `sed` edits |
| **F tree** | `447d2c2f4d21cdcaffdc95ce9b64928254f7ab3a` | |
| **F parent (sole)** | `6edf37569d49f2f3fce18c3f9250a36b40b52e55` | `git cat-file commit` |

No mismatch at any step. F's message is one line, "Add public indexed discovery and read-only inspect CLI for stored records", with no attribution trailer. F was checked out detached with a clean work tree. The diff against the base is 29 files, +3396/−80.

## Findings by severity

### Critical
None.

### High
None.

### Medium

**M2 (reassessed, partly closed) — the 256 MiB cap is a pre-read check only, and every invocation replays the whole archive.**
- Where: `src/cli/inspect.ts:36` (constant), `:71-82` (`checkArchiveSize`), `:84-99` (`fromArchive`); `src/persistence/export.ts:295` (`readFile` with no bound).
- What holds: the cap is on the total of all directory entries, taken with `lstat` before any file is read. A sparse copy totalling cap + 1 byte exits 5 with `inspect: store-error (archive exceeds 256 MiB)` in about 0.7 s, in text and JSON. More than four entries, or a non-file entry, is exit 4.
- What remains:
  - The size check and the read are separate steps. A file that grows or is replaced between them is read in full.
  - Peak memory is a multiple of the cap (bytes, decoded text, parsed rows, the memory store's copy). Not measured.
  - Each invocation re-reads, re-validates and re-indexes the entire archive once. Paging through N pages costs N full replays. Measured 0.67–0.74 s per call on a 132 KB export (mostly process start); not measured near the cap.
- Impact: a large export makes each page slow and memory-heavy; a directory changing underneath can exceed the cap. No data is changed.
- Reproduce: copy an export, `truncate` one file so the total is 268,435,457 bytes, run `inspect --archive COPY --type model`.
- Remedy: enforce the bound while reading (bounded read or `fstat` on the open handle), and document the per-call replay cost next to the cap in `docs/persistence/README.md:77-81`.

### Low

**L-A — damaged archive content is reported as bad usage (exit 4), indistinguishable from a bad flag.**
- Where: `src/cli/inspect.ts:86-96` and `validate` at `:40-46`, which converts any thrown error to `UsageError`.
- Observed: changing one name inside `revisions.jsonl` gives exit 4 with only the usage line (JSON: `reasonCode: "bad-usage"`). An empty directory also gives 4. A missing directory, or a file given as the directory, gives 5.
- Impact: this is documented and matches "malformed input is a usage error", but an operator cannot tell a typo from a corrupted export. By reading, a transient I/O error during the read where the files are still readable afterwards would also be reported as 4; I did not trigger that.
- Remedy: keep exit 4 but add a distinct reason code such as `archive-invalid`, and let only parse/validation failures map to it.

**L-B — PostgreSQL `index.updatedAt` is the wall-clock time of the last index write or rebuild, not source freshness.**
- Where: `src/persistence/postgres/discovery.ts:64` (`new Date().toISOString()`); the CLI labels it `timeBasis: "index"` at `src/cli/inspect.ts:128`; `docs/persistence/README.md:73`.
- The archive path is different and correct: `updatedAt` is the last operation's `committedAt` (`src/cli/inspect.ts:97`, `src/persistence/memory-store.ts:201-202`), labelled `source-ledger time`. My export showed `2026-01-01T00:00:03.000Z`, the ledger time I set, not the run time, identical across 274 invocations.
- Impact: after a migration backfill or `rebuildDiscoveryIndex`, the PostgreSQL value is the rebuild time. A reader can take it for "data current as of". `indexedThrough` (revision sequence) is the dependable freshness signal on both paths.
- Not exercised live (no server); from source reading.
- Remedy: say in the README that `timeBasis: "index"` can be a rebuild time and that `indexedThrough` is the measure of coverage.

**M1 (reassessed, downgraded to Low) — Unicode folding is consistent across adapters; the remaining items are fold limits.**
- Where: `src/persistence/discovery.ts:49-53` (`nfc.toLowerCase().toUpperCase().toLowerCase().normalize("NFC")`), `:29` (ill-formed strings rejected).
- One JavaScript function folds both the stored names and the query for both adapters; PostgreSQL compares digests of the folded key, with no SQL `lower()` or collation. The adapters cannot disagree within one Node version.
- Observed through the spawned CLI on a real export:
  - `strasse` and `Straße` with `--ignore-case` each return `Straße`, `STRASSE` and the alias `strasse`.
  - `οδοσ` returns `ΟΔΟΣ` and `οδος` (final sigma).
  - Composed and decomposed `Café` match each other in exact mode; `CAFÉ` matches both; `cafe` matches neither (accents stay significant).
  - `istanbul` and `ISTANBUL` return `istanbul`, `ISTANBUL`, `ıstanbul`.
  - `İstanbul` (U+0130) returns only itself, and is not returned for `istanbul`.
- Residual: the U+0130 behaviour is not stated in the README; folding is not NFKC; PostgreSQL stores keys computed with the writing Node's Unicode tables and `INDEX_VERSION` (`src/persistence/postgres/discovery.ts:29`) does not record that version.
- Remedy: document the U+0130 case and the no-compatibility-folding rule; rebuild the index when the pinned Node version changes.

**L1 (reassessed, closed with one residual) — malformed ports in `TESSERA_PG_URL`.**
- Where: `src/cli/inspect.ts:48-68`.
- Observed, text and JSON, all exit 4 with the usage line only: authority port `notaport`, `99999`, `0`, empty, ` 6543`, `+6543`; query `port=abc`, `port=`, `port=70000`, duplicate `port`, percent-encoded `p%6Frt`; bad percent escape; bad IPv6 literal; `?host=`; multi-host with a bad port.
- Residual: `postgres://…@hostA,hostB/db` (multi-host, no ports) passes validation and fails later as exit 5 rather than 4. No detail is printed either way.
- Remedy: reject a comma in the host during validation.

**L-C — text output leaves some invisible and directional characters unescaped.**
- Where: `src/cli/inspect.ts:121-124`. The escape set is C0 (via `JSON.stringify`), U+007F–009F, U+2028/2029, U+202A–202E, U+2066–2069.
- Not covered: U+200E/200F, U+061C, zero-width characters, U+FEFF. Terminal escape sequences and line breaks are covered, so there is no line forging; a record name can still render misleadingly.
- From source reading; not exercised.
- Remedy: add those code points to the escape class.

**L-D — the published `MemoryStoreApi` type was not updated.**
- Where: `src/persistence/contracts.ts:624` still declares `createMemoryStore(): Store`, while `src/persistence/memory-store.ts:162` now accepts `{ sourceWatermark }`.
- Impact: none at runtime, and it is additive; callers typed against the interface cannot pass the option.
- Remedy: widen the interface signature.

**L-E — name search covers current heads only.**
- Observed: after two revisions renaming `Alpha` to `Alpha3`, `--name Alpha` returns "not in this store" while `--name Alpha3` matches. Superseded names are reachable only through `--history`.
- Impact: consistent with listing heads, but "not in this store" for a name that an older revision still carries can mislead.
- Remedy: one sentence in the README.

### Informational
- The notice "Record validity implies no verification, admission, trust, availability or ranking." is printed on every result. It is a disclaimer, and the only line in any output I captured that contains verification, trust, admission, availability, ranking, "valid" or "exist" wording. On `--postgres` the CLI validates nothing itself, so "Record validity" refers to the store's own write-time checks.
- `openPostgresStore` still defaults to `migrate = true` (`src/persistence/postgres/index.ts:326`), unchanged from the base. The CLI passes `migrate: false` (`src/cli/inspect.ts:109`) and reads in a read-only transaction; a pending migration becomes exit 5.
- A cursor is bound to the query but not to the page size: a cursor from `--limit 100` continued correctly with `--limit 5`.
- Type and name pages list heads without freezing a snapshot (documented).
- The migration backfill runs inside one transaction under the store lock, so writers wait for its duration on a large store (source reading).

## What was checked and what it showed

**Bin maps, `verify`, dependencies, interfaces, grants**
- `package.json` and `package-lock.json` each gain exactly one bin entry, `"inspect": "dist/cli/inspect.js"`; `package.json` also gains the `inspect` script. `verify` stays in both maps.
- No dependency, override or `vendor/` change. `src/cli/verify.ts`, `scripts/`, `tsconfig.json` and `azure-pipelines.yml` are not in the diff.
- `src/persistence/index.ts` adds one export line (`discover`, `prepareDiscovery`). `contracts.ts` is additions only; `StoreReader.discover` is optional. The 78 lines removed from `postgres/index.ts` were private helpers moved to `postgres/rows.ts`.
- No authorizer, operations or export source file is in the diff. The spawned CLI needed no grant, login or capability for any query.

**Original tests**
- Five pre-existing test files are touched, with five removed lines in total. None removes, renames or skips a test or weakens an assertion: a table list is split into v1 and v2 lists, the raw `INSERT` fixture gains `index_version`, an import is widened, and the bin expectation gains `inspect`.
- F runs 1230 tests against the stated 1099 originals. I did not count the base's tests separately, so "all 1099 preserved" rests on the diff reading above, not on a count.

**Spawned CLI against real directory exports** (two scripts, 300+ invocations, Node 24.21.0, empty environment)
- Export built through the public API: 120 revisions, 117 model heads, one model-version, a three-revision history, colliding names and aliases.
- Head, revision, history: `--subject` returns the head (`Alpha3`); `--revision` returns the first revision; `--subject ID --history` returns sequences 1, 119, 120 in order with correct `previousRevisionId` links.
- Misses: subject, revision, history, type with no rows, name, incoming and outgoing all exit 0 with `not in this store` (text) or `"message":"not in this store"` and `items: []` (JSON). No "does not exist" wording anywhere.
- Ambiguous names: `--name Shared` returns three heads (two by alias); with `--ignore-case`, four. Each subject appears once.
- Links: `--outgoing --subject <model-version>` and `--incoming --subject <model>` return the same link with `field: "/modelId"`; `--incoming --revision` and `--outgoing --revision` return `field: "/previousRevisionId"`. One hop per call.
- Pagination over 117 heads: default (25) gives 5 pages of 25,25,25,25,17; `--limit 1` gives 117 pages; `--limit 100` gives 100 + 17. Every walk returned 117 unique items in ascending sequence. A final page that exactly fills its limit returns `nextCursor: null`. History with `--limit 3` over three revisions returns `nextCursor: null`.
- Rejected with exit 4: `--limit` 0, 101, −1, 1.5, 01; garbage, tampered and other-query cursors; `--limit` on a point query; two queries; duplicate flag; empty value; no query; positional argument; `--json=x`; unknown type; malformed revision URN; both directions together.
- Repeated output: byte-identical across runs in text and JSON for type, history, name, incoming, outgoing and miss queries.
- Read-only: file sizes, mtimes and SHA-256 of all four archive files were identical before and after 274 invocations; no file was added.

**Usage 4 versus store 5, and `TESSERA_PG_URL` suppression** (synthetic values only; no real connection details were used or are shown here)
- 22 URL shapes × text and JSON. Output was scanned for the synthetic user, password, host, ports, database name, any `postgres://` text, driver error names and stack frames: no hit in any case.
- Exit 5 (`inspect: store-error`, JSON `reasonCode: "store-error"`): well-formed URL to an unreachable host, with and without a valid `?port=`.
- Exit 4 (usage line, JSON `reasonCode: "bad-usage"`): unset, empty, non-URL, `http:` scheme, and every malformed-port form listed under L1.
- `--archive` and `--postgres` together: 4. `--archive DIR` with the variable set: exit 0, variable ignored. A URL passed as the `--archive` value: 4, not echoed.

**Documentation**
- Only `docs/persistence/README.md` changes; no new document. It covers usage, `--json` fields, exit codes 0/4/5, page size default 25 and range 1–100, the 256 MiB cap, and both time bases. Its claims match what I observed, except the points in L-B, M1 and L-E where it is silent.

## Commands, exits and counts

| Command | Exit | Result |
|---|---|---|
| `git fetch --depth 1 origin 6edf3756…` + `rev-parse` | 0 | base commit and tree match |
| `git ls-remote <goal trunk>` | 0 | `6e069303…` on HEAD and main |
| `sha256sum -c SHA256SUMS` (in `delivery/job4`) | 0 | 2 of 2 OK |
| overlay, fixture replay, `git add`, `git write-tree` | 0 | 29 paths, tree `447d2c2f…` |
| `git fetch <bundle> refs/heads/job4` | 0 | `351c5de4…` |
| `git cat-file commit … \| sed … \| git hash-object -t commit -w --stdin` | 0 | `4e5fe678…` |
| `node -v` / `npm -v` | 0 | `v24.21.0` / `11.19.0` (official tarball, checksum verified) |
| `npm run install:offline` | 0 | |
| `TESSERA_STRICT_RUNTIME=1 npm run check` (all 44 suites, none disabled) | **1** | install, typecheck and build passed; tests 1230, pass 1229, **fail 1**, skipped 0, cancelled 0, 397 s |
| `node --test test/pg-client-socket.test.mjs` on F | 1 | same abort |
| same file on the base tree, built with the same toolchain | 1 | same abort |
| `npm run test:postgres` with no `TESSERA_PG_URL` | 1 | "TESSERA_PG_URL is required"; nothing ran |
| CLI exercise scripts | 0 | results above |

**The one failing test.** `test/pg-client-socket.test.mjs` fails at file level (`test/pg-client-socket.test.mjs:1:1`, "test failed") because the Node process aborts with a native assertion: `node::InternalCallbackScope::Close() at ../src/api/callback.cc:165 — Assertion failed: (env_->execution_async_id()) == (0)`. That file and the client it tests are byte-identical in F and the base, and the base aborts the same way on this machine. I therefore attribute it to this sandbox (which gives each command a private network) rather than to F, but I did not confirm the cause, and the strict check did not pass here. All 43 other suites passed, including every new discovery and inspect suite.

## Coverage gaps

- **No live PostgreSQL.** No server binary is installed and none was reachable, so `npm run test:postgres` did not run and there is no server version to report. The `--postgres` success path, the "never runs migrations" behaviour, the v2 migration backfill on a real server and L-B are assessed from source and from the PGlite suites inside `npm run check` only.
- The strict check is not green on this machine (above); a run on a machine with ordinary loopback networking is needed to settle it.
- The 1099-original count was not independently recounted.
- The cap was tested at cap + 1 byte only, not at exactly 256 MiB, and memory use near the cap was not measured.
- The transient-I/O-as-usage path in L-A and the unescaped characters in L-C were not triggered.
- No hosted CI result is claimed or was consulted.
