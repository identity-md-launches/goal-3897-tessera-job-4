import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalDigest, canonicalize, createArchiveService, createAuthorizer, createMemoryStore, createOperations,
  discover, MIGRATIONS, openPostgresStore, sha256Hex,
} from "../dist/persistence/index.js";
import { migrateSchema } from "../dist/persistence/postgres/migrations.js";
import { id, sample } from "./support/canonical/index.mjs";
import { revisionRow } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";

const type = { kind: "type", recordType: "model" };
const head = { kind: "head", id: id("model", 1) };
const history = { ...head, kind: "history" };
const revision = { kind: "revision", id: id("revision", 1) };
const name = value => ({ kind: "name", name: value });
const query = (store, input) => store.read(reader => discover(reader, input));
const sequences = page => page.items.map(row => row.sequence);
const target = "long\0" + "e\u0301".repeat(3000);
const inbound = { kind: "inbound", targetKind: "subject", id: target };
const outbound = { kind: "outbound", targetKind: "revision", id: revision.id };
const current = { kind: "outbound", targetKind: "subject", id: head.id };
const first = sample("model");
const model = (sequence, overrides = {}) => {
  const record = { ...first, modelId: id("model", sequence), revisionId: id("revision", sequence), ...overrides };
  return revisionRow(sequence, {
    subjectId: record.modelId, revisionId: record.revisionId, previousRevisionId: record.previousRevisionId ?? null, record,
  });
};
const renamed = sequence => model(sequence, { modelId: head.id, previousRevisionId: revision.id, name: "Revised" });
const links = n => Array.from({ length: n }, () => ({ sourceId: target }));
const invalid = { code: "invalid-request" };
const integrity = { code: "integrity" };

async function database(t, log = []) {
  const db = await openPglite();
  t.after(() => db.close());
  return {
    query: db.query,
    transaction: fn => db.transaction(tx => fn({
      query(sql, params) {
        log.push({ sql, params });
        return tx.query(sql, params);
      },
    })),
  };
}

test("postgres discovery: fresh misses, opaque IDs and names, staged writes, rollback and reopen", async t => {
  const client = await database(t);
  const store = await openPostgresStore({ client });
  for (const q of [head, history, revision, type, name("missing"), inbound, outbound, current]) {
    assert.deepEqual(await query(store, q), {
      items: [], nextCursor: null, index: { updatedAt: null, indexedThrough: 0 },
    });
  }
  const rows = [
    model(1, { name: target, alternativeNames: [target.normalize(), "Café", "CAFÉ"] }),
    model(2, { name: "Cafe\u0301", alternativeNames: ["café"] }),
    revisionRow(3, { subjectId: target, revisionId: id("revision", 3) }),
  ];
  await store.transact(async tx => {
    await tx.appendRevisions(rows);
    assert.deepEqual((await tx.discover(name(target.normalize()))).items, [rows[0]]);
    assert.deepEqual((await tx.discover({ ...head, id: target })).items, [rows[2]]);
  });
  const before = await query(store, name("Café"));
  assert.deepEqual(before.items, rows.slice(0, 2));
  assert.equal(before.index.indexedThrough, 3);
  assert.equal(new Date(before.index.updatedAt).toISOString(), before.index.updatedAt);
  assert.deepEqual((await query(store, name("CAFÉ"))).items, [rows[0]]);
  assert.deepEqual((await query(store, { ...name("cAfÉ"), match: "insensitive" })).items, before.items);
  for (const q of [name("Caf"), { ...head, id: target.normalize() }, name("other")]) {
    assert.deepEqual(await query(store, q), { ...before, items: [] });
  }
  assert.deepEqual((await query(store, { ...history, id: target })).items, [rows[2]]);
  await assert.rejects(store.transact(async tx => {
    await tx.appendRevisions([renamed(4)]);
    assert.deepEqual(sequences(await tx.discover(name("Café"))), [2]);
    throw new Error("abort");
  }), /abort/);
  await store.close();
  const reopened = await openPostgresStore({ client, migrate: false });
  assert.deepEqual(await query(reopened, name("Café")), before);
  await reopened.transact(tx => tx.appendRevisions([renamed(4)]));
  assert.deepEqual(sequences(await query(reopened, type)), [2, 4]);
  assert.deepEqual(sequences(await query(reopened, history)), [1, 4]);
  assert.deepEqual(sequences(await query(reopened, head)), [4]);
  assert.deepEqual(sequences(await query(reopened, revision)), [1]);
  assert.deepEqual(sequences(await query(reopened, name(target))), []);
  assert.deepEqual(sequences(await query(reopened, name("Café"))), [2]);
});

test("postgres discovery: page boundaries, exclusive seeks, repeated links and query-bound cursors", async t => {
  const log = [];
  const client = await database(t, log);
  const store = await openPostgresStore({ client });
  const rows = Array.from({ length: 102 }, (_, i) => model(i + 1, { sources: links(i === 0 ? 101 : 1) }));
  await store.transact(tx => tx.appendRevisions([...rows, renamed(103)]));
  assert.equal((await query(store, type)).items.length, 25);
  assert.equal((await query(store, inbound)).items.length, 25);
  const page = await query(store, { ...type, limit: 100 });
  assert.deepEqual(page.items, rows.slice(1, 101));
  assert.ok(page.nextCursor);
  const last = await query(store, { ...type, cursor: page.nextCursor });
  assert.deepEqual(sequences(last), [102, 103]);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(await query(store, { ...type, cursor: page.nextCursor }), last);
  for (const q of [{ ...type, limit: 0 }, { ...type, limit: 101 }, { ...type, limit: 1.2 },
    { ...type, cursor: "" }, { ...type, cursor: page.nextCursor + "x" }, { ...history, cursor: page.nextCursor },
    { ...head, limit: 1 }, { ...revision, id: "bad" }]) await assert.rejects(query(store, q), invalid);
  const outgoing = await query(store, { ...outbound, limit: 100 });
  assert.deepEqual(outgoing.items.map(item => item.ordinal), Array.from({ length: 100 }, (_, i) => i + 1));
  assert.deepEqual((await query(store, { ...inbound, limit: 100 })).items, outgoing.items);
  assert.deepEqual((await query(store, current)).items, (await query(store, {
    ...inbound, targetKind: "revision", id: revision.id,
  })).items);
  assert.equal((await query(store, current)).items[0].field, "/previousRevisionId");
  assert.deepEqual((await query(store, { ...inbound, id: target.normalize() })).items, []);
  await assert.rejects(query(store, { ...inbound, cursor: outgoing.nextCursor }), invalid);

  // Check the actual statements on a second page. Tiny fixtures may otherwise
  // favour a sequential scan, so ask the planner to show available index paths.
  await client.query("SET enable_seqscan = off");
  await client.query("SET enable_bitmapscan = off");
  for (const [q, index, expected] of [
    [type, "tessera_types", [102, 103]], [history, "tessera_history", [103]],
    [name(first.name), "tessera_names_pkey", [102]],
    [inbound, "tessera_inbound", [1, 2]], [outbound, "tessera_links_pkey", [1]],
  ]) {
    const initial = await query(store, { ...q, limit: q === history ? 1 : 100 });
    assert.ok(initial.nextCursor);
    log.length = 0;
    const result = await query(store, { ...q, limit: 2, cursor: initial.nextCursor });
    assert.deepEqual(sequences(result), expected);
    if (q === inbound || q === outbound) {
      assert.equal(result.items[0].ordinal, 101);
      assert.equal(result.items[0].field, "/sources/100/sourceId");
    }
    for (const { sql } of log) assert.doesNotMatch(sql, /\bOFFSET\b|long\0/i);
    const seeks = log.filter(({ sql }) => /ORDER BY/i.test(sql));
    assert.equal(seeks.length, 1);
    const [{ sql, params }] = seeks;
    assert.equal(params.at(-1), 3);
    assert.match(sql, / > .*ORDER BY.*LIMIT \$\d/s);
    const plan = (await client.query("EXPLAIN " + sql, params)).rows.map(row => row["QUERY PLAN"]).join("\n");
    assert.match(plan, new RegExp("Index (Only )?Scan using " + index));
    assert.match(plan, /Index Cond:.*>/);
    assert.doesNotMatch(plan, /Seq Scan|Sort/);
  }
});

// Seed the released schema directly. The current adapter deliberately refuses
// to open it without migrating, even in read-only mode.
async function seedV1(client, rows) {
  await migrateSchema(client, [MIGRATIONS[0]], true, 0);
  await client.transaction(async tx => {
    for (const row of rows) {
      const key = canonicalDigest(row.subjectId);
      await tx.query("INSERT INTO tessera_revisions VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [row.sequence, row.revisionId, key, row.recordType, row.previousRevisionId, row.operationRef,
          row.sha256, canonicalize(row.record)]);
      await tx.query(`INSERT INTO tessera_heads VALUES ($1,$2,$3,$4,$5)
ON CONFLICT (subject_key) DO UPDATE SET revision_id = EXCLUDED.revision_id, sequence = EXCLUDED.sequence`,
        [key, canonicalize(row.subjectId), row.recordType, row.revisionId, row.sequence]);
    }
  });
}

test("postgres discovery: v1 upgrade excludes writers, rolls back a late failure and resumes", async t => {
  const log = [];
  const client = await database(t, log);
  assert.equal(sha256Hex(MIGRATIONS[0].sql), "4277f79899117b79172ccd78bdcdb4ec9a6247611193b280d3f324609050697d");
  const rows = Array.from({ length: 100 }, (_, i) => model(i + 1, { sources: links(1) }));
  await seedV1(client, [...rows, renamed(101)]);
  await assert.rejects(openPostgresStore({ client, migrate: false }), integrity);
  await client.query("UPDATE tessera_revisions SET sha256='broken' WHERE sequence=101");
  await assert.rejects(openPostgresStore({ client }), integrity);
  assert.deepEqual((await client.query("SELECT version FROM tessera_schema_migrations")).rows, [{ version: 1 }]);
  for (const table of ["tessera_names", "tessera_links", "tessera_discovery", "tessera_history", "tessera_types"]) {
    assert.equal((await client.query("SELECT to_regclass($1) AS relation", [table])).rows[0].relation, null);
  }
  await client.query("UPDATE tessera_revisions SET sha256=$1 WHERE sequence=101", [renamed(101).sha256]);
  log.length = 0;
  const store = await openPostgresStore({ client });
  const lock = log.findIndex(({ sql }) => sql.includes("LOCK TABLE tessera_lock IN EXCLUSIVE MODE"));
  const scans = log.filter(({ sql }) => sql.includes("FROM tessera_revisions"));
  assert.ok(lock >= 0 && lock < log.indexOf(scans[0]));
  assert.deepEqual(scans.map(s => s.params), [[0, 100], [100, 100]]);
  assert.ok(scans.every(s => /sequence > \$1 ORDER BY sequence LIMIT \$2/.test(s.sql)));
  assert.ok(log.findIndex(({ sql }) => sql.includes("INSERT INTO tessera_schema_migrations")) > log.indexOf(scans[1]));
  assert.deepEqual(sequences(await query(store, history)), [1, 101]);
  assert.deepEqual(sequences(await query(store, name(first.name))).slice(0, 2), [2, 3]);
  assert.deepEqual(sequences(await query(store, name("Revised"))), [101]);
  assert.deepEqual(sequences(await query(store, outbound)), [1]);
  assert.equal((await query(store, inbound)).index.indexedThrough, 101);
  assert.deepEqual(sequences(await query(store, current)), [101]);
});

test("postgres discovery: canonical data is checked before returning indexed results", async t => {
  const client = await database(t);
  const store = await openPostgresStore({ client });
  await store.transact(tx => tx.appendRevisions([model(1, { sources: links(1) })]));
  await client.query("UPDATE tessera_names SET name_key=$1 WHERE mode='exact'", [canonicalDigest("wrong")]);
  await assert.rejects(query(store, name("wrong")), integrity);
  await client.query("UPDATE tessera_links SET field='/wrong'");
  for (const q of [inbound, outbound]) await assert.rejects(query(store, q), integrity);
  await client.query("UPDATE tessera_revisions SET canonical='{}'");
  for (const q of [revision, head, history, type, current, inbound]) await assert.rejects(query(store, q), integrity);
});

test("postgres discovery: authorized archive import rebuilds head and historical postings", async t => {
  const actor = { id: "editor" };
  const grant = { id: "grant", actorId: actor.id, recordTypes: "*",
    actions: ["records.create", "records.revise", "archive.import", "archive.export"] };
  const authorizer = createAuthorizer([grant]);
  const source = createMemoryStore();
  const ops = createOperations({ store: source, authorizer });
  for (const record of [first, renamed(2).record]) {
    const result = await ops.write(actor, grant, {
      operationRef: record === first ? "create" : "revise",
      type: record === first ? "records.create" : "records.revise", records: [record],
      expectedHeads: { [head.id]: record.previousRevisionId ?? null },
    });
    assert.equal(result.status, "succeeded");
  }
  const result = await createArchiveService({ store: source, authorizer }).exportArchive(actor, grant);
  assert.equal(result.status, "succeeded");
  const store = await openPostgresStore({ client: await database(t) });
  const service = createArchiveService({ store, authorizer });
  assert.equal((await service.importArchive(actor, grant, result.archive)).status, "succeeded");
  for (const q of [head, history, revision, type, current, name(first.name), name("Revised"),
    { ...inbound, targetKind: "revision", id: revision.id }]) {
    const page = await query(store, q);
    assert.deepEqual(page.items, (await query(source, q)).items);
    assert.equal(page.index.indexedThrough, 2);
    assert.ok(page.index.updatedAt);
  }
});
