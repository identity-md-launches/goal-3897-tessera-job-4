# Tessera Job 4 release candidate

All 61 live tests and 62 focused tests passed. The full strict check failed on the same socket suite as the base. Comparing TAP subtest names and multiplicities confirmed all original cases were retained and 104 cases were added. Independent frozen review is pending.

| Revision | Commit | Tree |
|---|---|---|
| Base and sole parent | `6edf37569d49f2f3fce18c3f9250a36b40b52e55` | `e75c05e7d82a05134905843a507532f90ca0eef7` |
| Frozen product | `351c5de4f2144a3786ded594c7c554facaae0285` | `070fe14ef3ae5d744c875d924e8a97844518dedd` |

I verified the fetched base IDs, applied the tracked overlay and reproduced the null-record failure against the accepting base. The projection now returns empty name and link sets for null, scalars and arrays. A regression checks stored rows and public reads. Write admission is unchanged. A new live CLI case checks refusal to migrate an empty schema, repeated JSON head reads with read-only transactions, freshness and unchanged stored data.

Memory uses ordered postings and binary search. PostgreSQL migration v2 adds history and head-type indexes, normalized model name keys, directional links with field pointers, and a freshness row. It backfills in batches of 100. Both adapters derive entries from revisions in the same transaction, including on import. Only current heads contribute names. Links retain historical occurrences.

Pages default to 25 and accept 1 through 100. An exclusive query-bound cursor resumes by ascending sequence and, for links, occurrence ordinal. One extra item determines continuation.

No new application or development dependencies. Vendored offline install. The supplied package and lockfile overlay registers inspect and preserves verify. Migration v1 matches the base.

## Checks

Node 24.21.0 and npm 11.19.0 ran the tests. PostgreSQL reported `server_version` 16.14 on a disposable @embedded-postgres/linux-x64@16.14.0-beta.17 fixture. The strict product run used a clean export of the staged tree. Offline installation, typecheck and build succeeded.

| Target | Command | Exit | Tests | Pass | Fail | Skip | Cancelled |
|---|---|---:|---:|---:|---:|---:|---:|
| Product | `TESSERA_STRICT_RUNTIME=1 npm run check` | 1 | 1203 | 1202 | 1 | 0 | 0 |
| Product | `npm run test:postgres` | 0 | 61 | 61 | 0 | 0 | 0 |
| Product | `node --test test/discovery*.test.mjs test/inspect*.test.mjs` | 0 | 62 | 62 | 0 | 0 | 0 |
| Product | `node --test test/pg-client-socket.test.mjs` | 1 | 1 | 0 | 1 | 0 | 0 |
| Base | `node --test test/pg-client-socket.test.mjs` | 1 | 1 | 0 | 1 | 0 | 0 |
| Base | `TESSERA_STRICT_RUNTIME=1 npm run check` | 1 | 1099 | 1098 | 1 | 0 | 0 |
| Product (fixture unavailable on first attempt) | `npm run test:postgres` | 1 | 61 | 0 | 61 | 0 | 0 |

Shared conformance covered memory, PGlite and live PostgreSQL. Focused tests covered migration rollback and retry, indexed seeks with EXPLAIN, import rebuild, malformed input, misses, ambiguous NFC aliases, history, pagination boundaries, both link directions, freshness and repeatable archive CLI output.

## Failures and limits

- The unchanged test/pg-client-socket.test.mjs:1:1 fails with a native Node assertion in InternalCallbackScope::Close (execution_async_id). The isolated suite fails on the base and product. No assertions were disabled and no suites were excluded from the strict run.
- The initial disposable server did not persist across commands. All 61 live tests failed on that attempt. Starting the fixture and running the full suite in one command resolved the connection refusal.
- Cursors resume a query across pages without freezing concurrent writes. Archive inspection validates the bounded export and builds a temporary index per invocation. Archive freshness is the last source ledger commit time, not a retrieval time.
- Independent review of the frozen commit is pending. No severity findings are available yet. No hosted CI result is claimed.

## Delivery

The product commit excludes release files. After freezing, I generated the incremental bundle, binary format-patch and SHA256SUMS together. The bundle requires the base above and advertises `refs/heads/job4`. Checksum verification, bundle verification, fast-forward from the bundle and separate `git am` replay each exited 0. Both clean base checkouts reached the frozen tree with no local changes.

| File | Bytes | SHA-256 |
|---|---:|---|
| `delivery/job4/tessera-job4.bundle` | 53253 | `b4b4dea514159b478bf52aa9ba099a12c65b0f5d4684b85c22c1403dd0b56ad3` |
| `delivery/job4/tessera-job4.patch` | 163737 | `1b00378820e4ecdde846907916b7344bb7f5f87c1cd1f9d90cbe236bee239982` |
| `delivery/job4/SHA256SUMS` | 171 | `9cc767332902dd705533e7cb9c7f6804d8560c0b7f5bb808efbea06e24c9fe01` |

See `delivery/job4/manifest.json` for machine-readable results and `delivery/job4/report.md` for this report.

## Product files changed

- `docs/persistence/README.md`
- `package-lock.json`
- `package.json`
- `src/cli/inspect-options.ts`
- `src/cli/inspect.ts`
- `src/persistence/contracts.ts`
- `src/persistence/discovery-memory.ts`
- `src/persistence/discovery.ts`
- `src/persistence/index.ts`
- `src/persistence/memory-store.ts`
- `src/persistence/postgres/discovery.ts`
- `src/persistence/postgres/index.ts`
- `src/persistence/postgres/migrations.ts`
- `src/persistence/postgres/rows.ts`
- `src/persistence/references.ts`
- `test/discovery-compat.test.mjs`
- `test/discovery-memory.test.mjs`
- `test/discovery-postgres.test.mjs`
- `test/discovery-references.test.mjs`
- `test/inspect-options.test.mjs`
- `test/inspect.test.mjs`
- `test/persistence-postgres.test.mjs`
- `test/postgres/conformance.test.mjs`
- `test/support/persistence/conformance.mjs`
- `test/support/persistence/discovery-conformance.mjs`
- `test/toolchain.test.mjs`
