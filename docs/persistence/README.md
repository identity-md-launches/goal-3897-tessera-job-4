# Persistence

Use `src/persistence/index.ts` from TypeScript or `dist/persistence/index.js`
after building. Discovery reads are public. They require no Tessera login,
grant or capability. The host owns the store and authenticates actors for
writes, export and restore as before. Keep raw SQL, transaction handles and
status lookups inside the host. The storage port enforces structural integrity
and has no caller identity.

## Inspect stored records

After `npm run build`, use `node dist/cli/inspect.js --help` for the full list
of types and options. Choose one source and one query. For example, with an
export in `./backup` or an already migrated database configured in `TESSERA_PG_URL`:

```sh
node dist/cli/inspect.js --archive ./backup --type model --limit 10 --json
node dist/cli/inspect.js --archive ./backup --name "Fixture Model" --ignore-case
node dist/cli/inspect.js --postgres --subject urn:tessera:model:00000001-0000-4000-8000-000000000001 --history
```

For an open store, run the same queries in a snapshot. Use `prepareDiscovery`
to validate external queries and cursors before opening a source. Pass the
original query, including page options, to `discover`.

```js
import { discover, prepareDiscovery } from "./dist/persistence/index.js";

async function models(store, name, cursor) {
  const query = { kind: "name", name, match: "insensitive", limit: 10 };
  if (cursor !== undefined) query.cursor = cursor;
  prepareDiscovery(query);
  return store.read(reader => discover(reader, query));
}
```

| CLI query | Discovery query fields | Result |
|---|---|---|
| `--subject ID` | `kind: "head", id` | Current revision of the opaque subject |
| `--revision URN` | `kind: "revision", id` | That exact revision, including a superseded one |
| `--subject ID --history` | `kind: "history", id` | All revisions including the head, oldest sequence first |
| `--type TYPE` | `kind: "type", recordType` | Current heads of this type |
| `--name NAME` | `kind: "name", name, match` | All matching model heads, once each |
| `--outgoing` with subject or revision | `kind: "outbound", targetKind, id` | References recorded by the head or specified revision |
| `--incoming` with subject or revision | `kind: "inbound", targetKind, id` | References to that literal target from any revision |

Names and `alternativeNames` match exactly after NFC normalization. Use
`--ignore-case` (`match: "insensitive"`) to apply the same Unicode operations
to both names in order — NFC, lowercase, uppercase, lowercase, NFC. This also
matches dotless `ı` with `i` and the ligature `ﬁ` with `fi`. There is no fuzzy
search. Links follow one hop. Choose `--subject` or
`--revision` (`targetKind` of `"subject"` or `"revision"`). Each link names
the source subject and revision, the JSON Pointer `field` and the target
`kind` and `id`. The target need not be present.

The first two queries return at most one item. The others take `--limit`
(default 25, range 1–100) and `--cursor` (API fields `limit` and `cursor`).
Results use ascending stored revision sequence, then one-based reference
ordinal for links. Pass the opaque `nextCursor` to the same query to continue
after the last item. Stop at `null`. A cursor does not freeze a snapshot.
Separate invocations can see intervening writes, including a new head.

Text output quotes stored strings. `--json` prints one object with `items`
(stored revision rows including the literal record, or links), `nextCursor`,
`index`, `source`, `timeBasis`, `message`, `notice` and `toolId`. Empty means
“not in this store” for the requested query and page. Record validity implies
no verification, admission, trust, availability or ranking.

Canonical rows remain authoritative. The derived index changes in the same
transaction as revisions and can be rebuilt from them during migration or
restore. `index.indexedThrough` is the indexed revision sequence.
`--postgres` uses only the PostgreSQL URL in `TESSERA_PG_URL`, never echoes
it and never runs migrations. It reports the store's `index.updatedAt`.
If supplied, the authority port and every `port` query parameter must each
contain only decimal digits and represent a value from 1 through 65535.

Each `--archive` call, even for a single page, validates and replays the
entire export in memory using default [limits](limits.md) and builds a
temporary index. Before reading file contents, `inspect` sums the sizes of
the manifest and three data files. A total above 256 MiB (268,435,456 bytes)
causes a store failure (exit **5**). Keep the export unchanged during the read.
Inspection leaves the directory unchanged and needs no restore grant. For archives,
`timeBasis: "source-ledger"` means `index.updatedAt` comes from the last
operation's `committedAt` in ledger order. That clock can move backwards.
It says nothing about the time of export, index reconstruction or later
changes at the source. An unavailable timestamp is `null`.

Exit **0** includes empty results, help and version. Exit **4** covers usage,
malformed URLs, invalid cursors and invalid archive content. Exit **5** covers
I/O, connection, schema and store failures. Diagnostics go to stderr.
With `--json`, failures also print `toolId`, `reasonCode` and `exitCode` as
one object on stdout.

## Write and replay

Run this as an ES module from the Tessera root after building. It uses the
existing minimal artifact fixture and an ephemeral store.

```js
import { readFile } from "node:fs/promises";
import {
  createAuthorizer, createMemoryStore, createOperations, subjectIdOf,
} from "./dist/persistence/index.js";

const record = JSON.parse(await readFile("fixtures/canonical/artifact/valid/minimal.json", "utf8"));
const subject = subjectIdOf(record);
const actor = { id: "catalog-editor" };
const grant = {
  id: "edit-artifact", actorId: actor.id, actions: ["records.create", "records.revise"],
  recordTypes: ["artifact"], subjects: [subject],
};
const authorizer = createAuthorizer([grant]);
const store = createMemoryStore();
try {
  const ops = createOperations({ store, authorizer });
  const request = {
    operationRef: "catalog-add-1", type: "records.create",
    records: [record], expectedHeads: { [subject]: null },
  };
  const result = await ops.write(actor, grant, request);
  if (result.status !== "succeeded") throw new Error(result.error.code);
  const retry = await ops.write(actor, grant, request);
  console.log(retry.replayed, await ops.status(request.operationRef));
  console.log(await store.read(reader => reader.listEvents(0, 100)));
} finally {
  await store.close();
}
```

Pass the original, unchanged grant object. A copied object or a grant sent as
JSON is denied. Grants default to no access when absent. Scope each grant by
actor, actions, record types, optional subject list and optional UTC instants
`notBefore` (inclusive) and `expiresAt` (exclusive). Reconfigure grants on
restart. Every target must be authorized, including on replay. Writes and restores
check grants again when the serialized transaction starts, including on retries.
For writes this second check supplies the event timestamp. Use plain JSON data
for requests. Dynamic proxies are rejected during size checks.

### History limits

History records only successful state changes, one event per committed
revision with `outcome: "succeeded"`. Denied, invalid, conflicting and failed
attempts leave no audit trail in history. A timeout adds no event of its
own. If the write later commits, only its success events appear. Replay
adds no events, and import restores existing history without a restore event.

Events include actor and grant IDs, target identifiers, operation reference,
type, time and optional evidence URI. Keep identifiers and evidence
references free of secrets, signed links and personal data.

### Revisions and retries

Use one record per subject. To revise, supply a new operation reference,
`type: "records.revise"`, a fresh revision ID and the same prior revision ID
in both `previousRevisionId` and `expectedHeads[subject]`. The entire batch
commits together. Only a successful write reserves its reference in the
ledger. Reuse the same reference and request for retries. The digest covers
actor ID and JCS request with missing evidence normalized to null. Record
order matters.
Changed requests, duplicate revisions and stale heads return `conflict`, with
one exception: limits and the validation budget are checked first, so a request
over a limit returns `invalid` (`limit-exceeded`) even when its head is also
stale. Fix the request size or limit first; refresh the head on `conflict`.

### Status limits

Neither `pending` nor `timeout` is durable. Each operations service tracks
in-flight requests in memory. An identical retry on that instance returns
`pending`. Another instance, or a fresh one after restart, can return
`unknown` from `status(ref)` while the write is still in flight. This means
only that the instance sees neither local work nor a stored receipt.

A `timeout` (default 30 seconds, also returned on abort) ends the caller's
wait. The write can still commit. Check `status(ref)` and retry with the
same reference and request.

`partial` signals missing or inconsistent stored effects and warrants investigation.
Status and replay read the operation's records and events to verify the receipt
and recompute the request digest. Their cost scales with the original batch.
`invalid`, `denied`, `unavailable` and `failed` distinguish input, permission,
storage availability and execution errors. Inspect `error.code` on a
non-successful write. Snapshot reads and `status(ref)` can reject with a
`PersistenceError` (for example `unavailable` when the database connection is
lost); `status` has no `unavailable` lookup value, so catch and retry it.

## Durable store

Replace the memory store with `await openPostgresStore({ client, ownsClient: true })`.
Supply a `SqlClient` whose transaction callback uses one connection and rolls
back on throw. `createPgSqlClient(connectionString)` is that client on
node-postgres; `TESSERA_PG_URL=<url> npm run test:postgres` runs the store's
suite against a real server. The offline tests use vendored PGlite, PostgreSQL compiled
to WebAssembly. See `test/support/persistence/pglite.mjs` for the wrapper.
Use a directory for persistence, close before reopening it and share one
client for overlapping operations. The default `ownsClient: false` leaves
client shutdown to the host.

`createPgSqlClient(connectionString, options)` bounds every transaction in time,
on both sides of the network:

- `leaseTimeoutMs` (default 60000): longest a transaction may hold its
  connection, lock waits included. On expiry the socket is destroyed, no COMMIT
  is sent afterwards, the connection is discarded and the transaction is
  `unavailable`. A write whose COMMIT was already sent is read back by the
  operations service.
- `statementTimeoutMs` (default 45000): the server cancels a statement that runs
  or waits this long, even when the client can no longer be reached.
- `idleInTransactionTimeoutMs` (default 30000): the server ends a session that
  holds an open transaction and hears nothing for this long, which releases the
  writer lock if the client's network goes silent.
- `connectionTimeoutMs` (default 30000): longest wait to connect or to obtain a
  connection from a full pool.

Both server bounds are set with `SET LOCAL` in the same round trip as `BEGIN`, so
a connection string, role or database setting cannot weaken them inside a
transaction. Both must be below `leaseTimeoutMs`; the client refuses otherwise.
They are also sent as session defaults for direct `query` calls, where a
connection string may override them; the store itself only uses transactions.
Keep both above the longest single statement and the longest validation of one
write. Each `query` call must hold one SQL statement; a multi-statement string
returns no rows.

If the network goes silent, the writer lock is released after at most
`statementTimeoutMs + idleInTransactionTimeoutMs` (a statement still running) or
`idleInTransactionTimeoutMs` (between statements), and the caller gets
`unavailable` at `leaseTimeoutMs`. A COMMIT sent just before the silence may
still have committed: the result is then read back from the ledger, or reported
as `unavailable` with an unknown outcome; retry with the same reference.

The lease deadline destroys the socket that node-postgres keeps privately, as
pg 8.23.1 does on its own connection timeout; pg has no public call that drops
a connection without waiting for the server. The pg version is pinned in
`package-lock.json`; a connection without that socket is refused before BEGIN,
and `test/pg-client-socket.test.mjs` checks the behaviour on the real driver.
Re-run it, and `npm run test:postgres`, when upgrading pg. The live suite covers
silent drops with a TCP relay that stops forwarding both ways without closing
either socket: after the lock, during a running statement and after COMMIT,
with a connection string that tries to disable both server bounds.

Stop all writers running older code before upgrading to schema v2. After the
upgrade the database rejects their appends. Resume writes with v2-aware code.

Opening applies ordered migrations under a transaction advisory lock, recording
each version, name and SQL digest in the same transaction. Use `migrate: false`
to require an up-to-date database. Writers acquire the exclusive lock on
`tessera_lock` before reading under read committed isolation. Readers use one
read-only repeatable read snapshot per callback. Keep callbacks free of
external effects because serialization failures and deadlocks may retry
(default three retries). History pages use an exclusive sequence cursor.

## Backup and restore

Issue a separate grant with `recordTypes: "*"`, no subject restriction and
the required `archive.export` or `archive.import` action. A restore grant
allows restoring all recorded identities and history. Only accept archives
from trusted sources. SHA-256 detects changes relative to the manifest and
does not authenticate its origin.

1. Create a service with `createArchiveService({ store, authorizer, limits })`.
   Call `await service.exportArchive(actor, grant)` and check for `succeeded`.
2. Call `await writeArchiveDir(emptyDirectory, result.archive)`. The default
   files are `manifest.json`, `revisions.jsonl`, `operations.jsonl` and
   `events.jsonl`. Preserve the exact UTF-8 bytes, including final newlines.
3. Without a database, use `const archive = await readArchiveDir(directory)`
   and `readArchive(archive, limits)` to verify and inspect the contents.
4. On an empty destination call `await service.importArchive(actor, grant, archive)`.
   Check the returned status. Import verifies the archive and restores all rows
   in one transaction without adding events. A nonempty store returns a conflict.

Use compatible [limits](limits.md) for writes, export and restore. Check raw
input with `checkJsonText` before parsing. A write validates each record, then the
record set together with the stored records it references (see
[validated writes](limits.md#validated-writes)). Use `checkValidationRecords`
before invoking Job 2's record-set validator yourself. Archives are materialized in memory, so bound
total backup size at the host before loading files.
