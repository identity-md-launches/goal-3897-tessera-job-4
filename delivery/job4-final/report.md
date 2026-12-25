# Tessera Job 4 release validation, frozen commit F

F was reproduced exactly. All 1099 base cases are retained. The live PostgreSQL suite passes 63/63. The full strict check **exits 1**: 1229 of 1230 pass, and the one failure is a native Node abort that also occurs on the clean base. My checks found no Critical or High issue, one Medium and two Low.

I did not write or change any of F's content. I only rebuilt the commit object from the specified inputs and tested it. Peers review F separately; their findings are not included or assumed here. No hosted CI result is claimed.

| Object | Commit | Tree |
|---|---|---|
| Base, and sole parent of F | `6edf37569d49f2f3fce18c3f9250a36b40b52e55` | `e75c05e7d82a05134905843a507532f90ca0eef7` |
| Frozen F | `4e5fe678f63626b99fc10d405aeb4aab93f8c8ca` | `447d2c2f4d21cdcaffdc95ce9b64928254f7ab3a` |
| Goal trunk used as source | `6e069303deed3742f26bb7e4c871a4948e09c398` | `0db3e388e7be0c7edae4a24f197d46d2efb97967` |
| Earlier bundle head | `351c5de4f2144a3786ded594c7c554facaae0285` | `070fe14ef3ae5d744c875d924e8a97844518dedd` |

Reproduction matched at every step: 28 overlay paths, each fixture replacement made once, fixture blob `dda5576a8d7f57e7a00f6a4b2abdcb164e5fec2f`, trunk `SHA256SUMS` (both files OK), `FETCH_HEAD`, tree and commit. The commit message has no attribution trailers. F stayed unmodified, and nothing was pushed.

## Results

Clean checkouts used Node 24.21.0, npm 11.19.0 and the vendored offline install. The live fixture was a disposable `@embedded-postgres/linux-x64@17.5.0-beta.15`; `SHOW server_version` returned **17.5**. Each fixture was started, used, stopped and deleted in one invocation.

| Target | Command | Exit | Tests | Pass | Fail | Skip |
|---|---|---:|---:|---:|---:|---:|
| F | `TESSERA_STRICT_RUNTIME=1 npm run check` | **1** | 1230 | 1229 | 1 | 0 |
| Base | `TESSERA_STRICT_RUNTIME=1 npm run check` | **1** | 1099 | 1098 | 1 | 0 |
| F | `npm run install:offline` | 0 | | | | |
| F | `npm run test:postgres` | 0 | 63 | 63 | 0 | 0 |
| Base | `npm run test:postgres` | 0 | 49 | 49 | 0 | 0 |
| F (run twice) | `node --test test/pg-client-socket.test.mjs` | **1**, **1** | 1 | 0 | 1 | 0 |
| Base (run twice) | `node --test test/pg-client-socket.test.mjs` | **1**, **1** | 1 | 0 | 1 | 0 |

No run had cancelled or todo tests. In both strict runs, the install, typecheck and build steps completed before the test step failed.

**The failure.** `test/pg-client-socket.test.mjs:1:1` dies with SIGABRT: `Assertion failed: (env_->execution_async_id()) == (0)` in `InternalCallbackScope::Close()` (`src/api/callback.cc:165`). F and the base fail identically, and the suite and `src/persistence/pg-client.ts` are unchanged from the base. The suite's one case (`:69`, silent active statement at the lease deadline) therefore gives no result here. The live suite's silent-connection cases do pass. No test was changed, filtered or bypassed.

**Coverage confirmed**
- **Retention:** comparing TAP subtest names and multiplicities, 0 base cases are missing and 131 are added. All 49 base live cases are retained and 14 are added. Existing expectations changed in two suites: the schema table list and the `bin`/`inspect` script wiring. The live retry fixture now supplies `index_version`.
- **PGlite, archive CLI and import rebuild:** all pass in the strict run. My own live import of 3000 revisions gave the same name result as the source store.
- **40001 retry:** `test/postgres/concurrency.test.mjs:152` passes. Effects roll back and the production retry loop succeeds.
- **Live inspect:** the suite's head case passes. I also ran 13 live queries covering every query kind, including misses. All exited 0 with byte-identical repeated JSON, and stored data was unchanged.

## Design as checked

- **Reads:** `StoreReader.discover?` is an optional addition, exposed through grant-free `discover` and `prepareDiscovery`. A store without it gets `unavailable`, never a scan. Write authorization, `verify` and canonical contracts are unchanged.
- **Index:** memory uses ordered postings with binary search. PostgreSQL migration v2 adds history and type indexes, plus tables for names, links and freshness. Entries are written in the revision transaction, and backfilled from stored revisions in batches of 100. Migration v1 is unchanged.
- **References:** one hop, naming the JSON Pointer field. Outgoing links by subject use its head. Incoming links include superseded source revisions, and targets need not be stored.
- **Pagination:** default 25, range 1–100. Order is ascending sequence, then link ordinal. Cursors are exclusive and bound to the query, and one extra row decides continuation. A cursor does not freeze a snapshot, so later writes can appear between pages.
- **Inspect:** exit 0 includes empty results ("not in this store"), 4 is usage and 5 is store failure. Output disclaims verification, admission, trust, availability and ranking.
- **Dependencies:** none added or upgraded. The lockfile change only registers the `inspect` bin.

## Findings from my checks

**Critical / High:** none.

**Medium: a malformed ambient `PGPORT` breaks the documented exit contract** (`src/cli/inspect.ts:58`)
- **Trigger:** `TESSERA_PG_URL` has no port and `PGPORT` is `notaport` or `99999`.
- **Effect:** `inspect` waits about 30 seconds, then exits **13** with Node's "unsettled top-level await" warning and no JSON error object. No connection details were printed.
- **Cause:** only ports in the URL are validated, but the driver falls back to `PGPORT`. A valid `PGPORT` is also honoured, contrary to "uses only the PostgreSQL URL" (`docs/persistence/README.md:72`).
- **Workaround:** put an explicit port in the URL, or unset `PGPORT`.

**Low: some index damage reads as an ordinary result** (`src/persistence/postgres/discovery.ts:156`, `:224`, `:237`)
- Deleting a name row or an incoming-link row by hand gave a shorter or empty page, with exit 0 and "not in this store". Deleting a head row shortened the type list.
- This needs out-of-band database changes; normal writes, imports and migrations did not cause it.

**Low: the index repair function is hard to find** (`src/persistence/postgres/migrations.ts:181`, `src/persistence/index.ts:25`)
- `rebuildDiscoveryIndex` repaired deleted names and links without changing stored records. However, it is absent from the public persistence entry point, the docs and the CLI.
- It does not restore a missing head row.

## Behaviour and limits

- **Old writers:** a real base build with its store open before the upgrade could still read afterwards, but its write was refused with no change to stored data. Reopening with base code fails as "schema is newer". Stop old writers before upgrading; there is no downgrade path. F with `migrate: false`, and therefore `inspect`, refuses a v1 database (exit 5).
- **Unicode:** exact matching is NFC only. `--ignore-case` applies NFC, lower, upper, lower, NFC, so it also joins ß/SS, σ/ς, ı/i and ﬁ/fi. Accents, İ/i and full-width letters stay distinct. A sweep of all 1,112,064 scalar values found the key stable under repeated folding and under upper- or lowercasing first. Keys use the runtime's Unicode tables (17.0 here), so rebuild the index if a Node upgrade changes them.
- **Archive cost:** every call, even for one item, validates the whole export and builds a temporary index in memory. A 3000-revision, 3.2 MB archive took about 1.6 s per call, of which about 0.7 s was CLI startup. Exports over 256 MiB are refused before their contents are read. I did not measure performance or memory near that limit.
- **Freshness:** for archives, `updatedAt` is the last source ledger commit time, not the export or read time, and it can move backwards. For PostgreSQL it is the last index update, so an import shows the import time.
- **Malformed ports:** 12 malformed URL-port forms all exited 4, including empty, 0, 65536, trailing letters, hex, encoded keys, shadowed values and full-width digits. `PGPORT` is the exception above.
- **Detected index damage:** discovery reads fail when the index does not cover the last stored revision. Wrong name sequences, missing outgoing links and missing heads on direct lookup also fail.
- **Scope:** one Linux x64 machine and PostgreSQL 17.5 only. No load, failover or multi-host testing.
- **Delivery files:** the trunk's `delivery/job4` bundle, patch and report describe the earlier commit `351c5de`, not F. Release F only with artifacts built from F.

## Changed paths (29)

- M `docs/persistence/README.md`
- M `package-lock.json`
- M `package.json`
- A `src/cli/inspect-options.ts`
- A `src/cli/inspect.ts`
- M `src/persistence/contracts.ts`
- A `src/persistence/discovery-memory.ts`
- A `src/persistence/discovery.ts`
- M `src/persistence/index.ts`
- M `src/persistence/memory-store.ts`
- A `src/persistence/postgres/discovery.ts`
- M `src/persistence/postgres/index.ts`
- M `src/persistence/postgres/migrations.ts`
- A `src/persistence/postgres/rows.ts`
- A `src/persistence/references.ts`
- A `test/discovery-compat.test.mjs`
- A `test/discovery-fold.test.mjs`
- A `test/discovery-memory.test.mjs`
- A `test/discovery-postgres.test.mjs`
- A `test/discovery-references.test.mjs`
- A `test/discovery-upgrade.test.mjs`
- A `test/inspect-options.test.mjs`
- A `test/inspect.test.mjs`
- M `test/persistence-postgres.test.mjs`
- M `test/postgres/concurrency.test.mjs`
- M `test/postgres/conformance.test.mjs`
- M `test/support/persistence/conformance.mjs`
- A `test/support/persistence/discovery-conformance.mjs`
- M `test/toolchain.test.mjs`
