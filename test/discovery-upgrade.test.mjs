// Index integrity across the v1 to v2 upgrade: writers opened by the code before
// migration v2, the freshness check of every read, and the rebuild from revisions.
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalDigest, canonicalize, discover, MIGRATIONS, openPostgresStore } from "../dist/persistence/index.js";
import * as postgres from "../dist/persistence/postgres/index.js";
import { migrateSchema } from "../dist/persistence/postgres/migrations.js";
import { id, sample } from "./support/canonical/index.mjs";
import { dump, eventRow, ledgerRow, revisionRow } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";

const integrity = { name: "PersistenceError", code: "integrity" };
const base = sample("model");
const model = (sequence, subject, name, overrides = {}) => {
  const record = { ...base, modelId: id("model", subject), revisionId: id("revision", sequence), name, ...overrides };
  return revisionRow(sequence, { subjectId: record.modelId, revisionId: record.revisionId,
    previousRevisionId: record.previousRevisionId ?? null, record });
};
const first = model(1, 1, "First", { sources: [{ sourceId: "publisher" }, { sourceId: "mirror" }] });
const second = model(2, 1, "Second", { previousRevisionId: first.revisionId });
const other = model(3, 2, "Other");
const ROWS = [first, second, other];

const read = (store, query) => store.read(reader => discover(reader, query));
const head = { kind: "head", id: first.subjectId };
const history = { kind: "history", id: first.subjectId };
const models = { kind: "type", recordType: "model" };
const named = name => ({ kind: "name", name });
const outbound = { kind: "outbound", targetKind: "revision", id: first.revisionId };
const current = { kind: "outbound", targetKind: "subject", id: first.subjectId };
const inbound = { kind: "inbound", targetKind: "revision", id: first.revisionId };
// Every kind, with misses, so an empty page is never returned over a stale index either.
const ALL = [head, history, models, named("Second"), named("missing"), outbound, current, inbound,
  { kind: "revision", id: first.revisionId }, { kind: "revision", id: id("revision", 99) },
  { kind: "head", id: "missing" }, { ...inbound, id: id("revision", 99) }];
const answers = store => Promise.all(ALL.map(query => read(store, query)));
const items = pages => pages.map(page => page.items);

async function database(t) {
  const client = await openPglite();
  t.after(() => client.close());
  return client;
}
async function opened(t, rows = ROWS) {
  const client = await database(t);
  const store = await openPostgresStore({ client });
  if (rows.length) await store.transact(tx => tx.appendRevisions(rows));
  return { client, store };
}

// The statements of the writer at commit 6edf375, in its order and with its text.
const V1 = {
  revisions: `INSERT INTO tessera_revisions
  (sequence, revision_id, subject_key, record_type, previous_revision_id, operation_ref, sha256, canonical)
SELECT sequence, revision_id, subject_key, record_type, previous_revision_id, operation_ref, sha256, canonical
FROM json_to_recordset($1::text::json) AS r (sequence bigint, revision_id text, subject_key text, record_type text,
  previous_revision_id text, operation_ref text, sha256 text, canonical text)`,
  heads: `INSERT INTO tessera_heads (subject_key, subject_id, record_type, revision_id, sequence)
SELECT subject_key, subject_id, record_type, revision_id, sequence
FROM json_to_recordset($1::text::json) AS r (subject_key text, subject_id text, record_type text, revision_id text, sequence bigint)
ON CONFLICT (subject_key) DO UPDATE SET subject_id = EXCLUDED.subject_id, record_type = EXCLUDED.record_type,
  revision_id = EXCLUDED.revision_id, sequence = EXCLUDED.sequence`,
  operation: "INSERT INTO tessera_operations (sequence, operation_ref, canonical) VALUES ($1, $2, $3)",
  events: `INSERT INTO tessera_events (sequence, operation_ref, canonical)
SELECT sequence, operation_ref, canonical
FROM json_to_recordset($1::text::json) AS r (sequence bigint, operation_ref text, canonical text)`,
};
const v1Append = (client, row) => client.transaction(async tx => {
  await tx.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await tx.query("LOCK TABLE tessera_lock IN EXCLUSIVE MODE");
  const { rows: [{ last }] } = await tx.query("SELECT coalesce(max(sequence), 0) AS last FROM tessera_revisions");
  assert.equal(Number(last) + 1, row.sequence);
  const keys = { subject_key: canonicalDigest(row.subjectId), record_type: row.recordType,
    revision_id: row.revisionId, sequence: row.sequence };
  await tx.query(V1.revisions, [JSON.stringify([{ ...keys, previous_revision_id: row.previousRevisionId,
    operation_ref: row.operationRef, sha256: row.sha256, canonical: canonicalize(row.record) }])]);
  await tx.query(V1.heads, [JSON.stringify([{ ...keys, subject_id: canonicalize(row.subjectId) }])]);
  const event = eventRow(row.sequence, row);
  const { sequence, ...receipt } = ledgerRow(row.sequence, [row], row.sequence);
  await tx.query(V1.operation, [sequence, receipt.operationRef, canonicalize(receipt)]);
  await tx.query(V1.events, [JSON.stringify([{ sequence: event.sequence, operation_ref: event.operationRef,
    canonical: canonicalize(event) }])]);
});
/** What a database without the fence would hold: a v1 append that did commit. */
async function unfencedAppend(client, row) {
  await client.query("ALTER TABLE tessera_revisions ALTER COLUMN index_version SET DEFAULT 2");
  await v1Append(client, row);
  await client.query("ALTER TABLE tessera_revisions ALTER COLUMN index_version DROP DEFAULT");
}

test("discovery upgrade: a v1 writer on a retained connection is refused after migration and commits nothing", async t => {
  const client = await database(t);
  await migrateSchema(client, [MIGRATIONS[0]], true, 0);
  // The control: the same statements are a valid writer until v2 is applied.
  await v1Append(client, first);
  await v1Append(client, second);
  const store = await openPostgresStore({ client });
  const [state, before] = [await store.read(dump), await answers(store)];
  assert.deepEqual(state.revisions, [first, second]);
  assert.deepEqual((await read(store, head)).items, [second]);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(v1Append(client, other), { code: "23502" });
    assert.deepEqual(await store.read(dump), state);
    assert.deepEqual(await answers(store), before);
  }
  // The refused writer leaves no gap behind: an indexing append takes the same sequence.
  await store.transact(tx => tx.appendRevisions([other]));
  const page = await read(store, named("Other"));
  assert.deepEqual(page.items, [other]);
  assert.equal(page.index.indexedThrough, 3);
  assert.deepEqual((await read(store, inbound)).items.map(link => link.sequence), [2]);
});

test("discovery upgrade: a fresh and an upgraded database have the same fence", async t => {
  const fresh = await opened(t, []);
  const upgraded = await database(t);
  await migrateSchema(upgraded, [MIGRATIONS[0]], true, 0);
  await v1Append(upgraded, first);
  await openPostgresStore({ client: upgraded });
  for (const client of [fresh.client, upgraded]) {
    const { rows } = await client.query(`SELECT is_nullable, column_default FROM information_schema.columns
WHERE table_name = 'tessera_revisions' AND column_name = 'index_version'`);
    assert.deepEqual(rows, [{ is_nullable: "NO", column_default: null }]);
    // A row that declares another index format is refused as well as one that declares none.
    await assert.rejects(client.query(`INSERT INTO tessera_revisions SELECT 9, 'r9', subject_key, record_type, NULL, 'o', sha256, canonical, 1
FROM (VALUES ('k', 'model', 's', 'c')) AS v (subject_key, record_type, sha256, canonical)`), { code: "23514" });
  }
});

test("discovery upgrade: every read fails while the index and the last stored revision differ", async t => {
  const { client, store } = await opened(t);
  await answers(store);
  const stale = async () => {
    for (const query of ALL) await assert.rejects(read(store, query), integrity, JSON.stringify(query));
    await assert.rejects(store.transact(tx => discover(tx, head)), integrity);
  };
  await unfencedAppend(client, model(4, 3, "Unseen"));
  await stale();
  // The reads of the original port do not use the index and still work.
  assert.equal((await store.read(reader => reader.counts())).revisions, 4);
  await client.query("UPDATE tessera_discovery SET indexed_through = 5");
  await stale();
  await client.query("DELETE FROM tessera_discovery");
  await stale();
});

test("discovery upgrade: the freshness and head checks are index seeks", async t => {
  const log = [];
  const client = await openPglite();
  t.after(() => client.close());
  const store = await openPostgresStore({ client: { ...client, transaction: fn => client.transaction(tx => fn({
    query: (sql, params) => { log.push({ sql, params }); return tx.query(sql, params); },
  })) } });
  await store.transact(tx => tx.appendRevisions(Array.from({ length: 300 }, (_, i) => model(i + 1, i + 1, "Same"))));
  await client.query("ANALYZE");
  await client.query("SET enable_seqscan = off");
  for (const [query, index] of [[models, "tessera_types"], [named("Same"), "tessera_names_pkey"], [head, "tessera_heads_pkey"]]) {
    log.length = 0;
    await read(store, query);
    const plans = [];
    for (const { sql, params } of log.filter(entry => /^\s*SELECT/.test(entry.sql))) {
      plans.push((await client.query("EXPLAIN " + sql, params)).rows.map(row => row["QUERY PLAN"]).join("\n"));
    }
    const all = plans.join("\n");
    assert.doesNotMatch(all, /Seq Scan on tessera_(revisions|heads|names|links)/);
    // Newest stored sequence, and newest sequence per head: one backward step each.
    assert.match(all, /Limit[^\n]*\n[^\n]*Index Only Scan Backward using tessera_revisions_pkey/);
    assert.match(all, /Limit[^\n]*\n[^\n]*Index Only Scan Backward using tessera_history[^\n]*\n\s*Index Cond: \(\(subject_key = /);
    assert.match(all, new RegExp(`using ${index}`));
  }
});

test("discovery upgrade: a head must be the last revision of its subject", async t => {
  const { client, store } = await opened(t);
  const key = canonicalDigest(first.subjectId);
  // An older revision of the same subject is consistent with its own record.
  await client.query("UPDATE tessera_heads SET revision_id = $1, sequence = 1 WHERE subject_key = $2", [first.revisionId, key]);
  await client.query("UPDATE tessera_names SET sequence = 1, name_key = $1 WHERE subject_key = $2 AND mode = 'exact'",
    [canonicalDigest("First"), key]);
  for (const query of [head, models, named("First"), current]) {
    await assert.rejects(read(store, query), integrity, JSON.stringify(query));
  }
  // The history itself does not depend on the head.
  assert.deepEqual((await read(store, history)).items, [first, second]);
  await client.query("DELETE FROM tessera_heads WHERE subject_key = $1", [key]);
  for (const query of [head, current]) await assert.rejects(read(store, query), integrity, "missing head");
  assert.deepEqual((await read(store, { ...head, id: "missing" })).items, []);
});

test("discovery upgrade: outbound postings must equal the links of the source revision", async t => {
  const { client, store } = await opened(t);
  const pages = [outbound, { ...outbound, limit: 1 }];
  const { nextCursor } = await read(store, pages[1]);
  assert.equal((await read(store, outbound)).items.length, 2);
  await client.query("INSERT INTO tessera_links VALUES (1, 3, '/sources/2/sourceId', 'subject', $1)", [canonicalDigest("extra")]);
  await assert.rejects(read(store, outbound), integrity, "one posting too many");
  await client.query("DELETE FROM tessera_links WHERE sequence = 1 AND ordinal >= 2");
  for (const query of [...pages, { ...outbound, cursor: nextCursor }]) {
    await assert.rejects(read(store, query), integrity, "last posting missing");
  }
  await client.query("DELETE FROM tessera_links");
  for (const query of [...pages, current]) await assert.rejects(read(store, query), integrity, "no posting at all");
  // A record without links has none to miss.
  assert.deepEqual((await read(store, { ...outbound, id: other.revisionId })).items, []);
});

test("discovery upgrade: updated_at is null or an ISO instant", async t => {
  const { client, store } = await opened(t);
  for (const value of ["yesterday", "", "2026-01-02", "2026-01-02T03:04:05Z", "2026-02-30T00:00:00.000Z"]) {
    await client.query("UPDATE tessera_discovery SET updated_at = $1", [value]);
    await assert.rejects(read(store, head), integrity, value);
  }
  for (const value of ["2026-01-02T03:04:05.678Z", null]) {
    await client.query("UPDATE tessera_discovery SET updated_at = $1", [value]);
    assert.equal((await read(store, head)).index.updatedAt, value);
  }
});

test("discovery upgrade: rebuilding restores the index from stored revisions in one transaction under the writer lock", async t => {
  const rebuild = postgres.rebuildDiscoveryIndex;
  const { client, store } = await opened(t);
  const expected = items(await answers(store));
  const state = await store.read(dump);
  await client.query("DELETE FROM tessera_links");
  await client.query("UPDATE tessera_names SET name_key = $1 WHERE mode = 'exact' AND sequence = 3", [canonicalDigest("wrong")]);
  await client.query("DELETE FROM tessera_discovery");
  await rebuild(client);
  assert.deepEqual(items(await answers(store)), expected);
  assert.deepEqual(await store.read(dump), state);
  // A gap left by a writer from before the fence.
  const unseen = model(4, 3, "Unseen");
  await unfencedAppend(client, unseen);
  await assert.rejects(store.transact(tx => tx.appendRevisions([model(5, 4, "Next")])), integrity);
  const log = [];
  await rebuild({ ...client, transaction: fn => client.transaction(tx => fn({
    query: (sql, params) => { log.push(sql); return tx.query(sql, params); },
  })) });
  const writes = log.findIndex(sql => /^(DELETE|INSERT|UPDATE)/.test(sql));
  assert.ok(log.indexOf("LOCK TABLE tessera_lock IN EXCLUSIVE MODE") >= 0);
  assert.ok(log.indexOf("LOCK TABLE tessera_lock IN EXCLUSIVE MODE") < writes);
  assert.ok(log.every(sql => !/(INTO|UPDATE|FROM) tessera_(revisions|heads|operations|events)/.test(sql) || sql.startsWith("SELECT")));
  const page = await read(store, named("Unseen"));
  assert.deepEqual([page.items, page.index.indexedThrough], [[unseen], 4]);
  await store.transact(tx => tx.appendRevisions([model(5, 4, "Next")]));
  // A damaged record stops the rebuild and leaves the previous index as it was.
  const before = await answers(store);
  await client.query("UPDATE tessera_revisions SET sha256 = 'broken' WHERE sequence = 5");
  await assert.rejects(rebuild(client), integrity);
  await client.query("UPDATE tessera_revisions SET sha256 = $1 WHERE sequence = 5", [model(5, 4, "Next").sha256]);
  assert.deepEqual(await answers(store), before);
});

test("discovery upgrade: rebuilding an empty store, or one that was not migrated", async t => {
  const { client, store } = await opened(t, []);
  await postgres.rebuildDiscoveryIndex(client);
  assert.deepEqual((await read(store, head)).index, { updatedAt: null, indexedThrough: 0 });
  const old = await database(t);
  await migrateSchema(old, [MIGRATIONS[0]], true, 0);
  await assert.rejects(postgres.rebuildDiscoveryIndex(old), integrity);
});
