import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalDigest, createArchiveService, createAuthorizer, createMemoryStore, createOperations,
  discover, prepareDiscovery, readArchive, subjectIdOf,
} from "../dist/persistence/index.js";
import { id, sample } from "./support/canonical/index.mjs";

const at = "2026-01-02T03:04:05.006Z";
const base = sample("model");
const model = n => ({ ...base, modelId: id("model", n), revisionId: id("revision", n) });
const row = (record, sequence) => ({
  sequence, subjectId: subjectIdOf(record), recordType: record.recordType, revisionId: record.revisionId,
  previousRevisionId: record.previousRevisionId ?? null, operationRef: "op-" + sequence,
  record, sha256: canonicalDigest(record),
});
const query = (store, q) => store.read(reader => discover(reader, q));
const sequences = page => page.items.map(item => item.sequence);
const type = { kind: "type", recordType: "model" };
const head = { kind: "head", id: base.modelId };
const history = { kind: "history", id: base.modelId };
const renamed = { ...model(1), previousRevisionId: base.revisionId, revisionId: id("revision", 3), name: "New" };
const invalid = { code: "invalid-request" };

test("public misses, opaque subject keys and detached canonical records", async () => {
  const store = createMemoryStore();
  for (const q of [head, history, type, { kind: "revision", id: base.revisionId },
    { kind: "name", name: "nothing" }, { kind: "inbound", targetKind: "subject", id: "absent" },
    { kind: "outbound", targetKind: "revision", id: base.revisionId }]) {
    assert.deepEqual(await query(store, q), {
      items: [], nextCursor: null, index: { updatedAt: null, indexedThrough: 0 },
    });
  }
  const artifact = { ...sample("artifact"), artifactId: "a\0e\u0301" };
  const lookup = { kind: "head", id: artifact.artifactId };
  await store.transact(tx => tx.appendRevisions([row(artifact, 1)]));
  const page = await query(store, lookup);
  assert.deepEqual(page.items, [row(artifact, 1)]);
  assert.equal(new Date(page.index.updatedAt).toISOString(), page.index.updatedAt);
  page.items[0].record.artifactId = "changed";
  page.index.indexedThrough = 42;
  assert.deepEqual((await query(store, lookup)).items, [row(artifact, 1)]);
  assert.equal((await query(store, lookup)).index.indexedThrough, 1);
  assert.deepEqual((await query(store, { ...lookup, id: "a\0é" })).items, []);
});

test("NFC exact and insensitive alias matches include all heads once, with no substring matching", async () => {
  const store = createMemoryStore();
  const first = { ...model(1), name: "Café", alternativeNames: ["Cafe\u0301", "CAFÉ", "Only alias"] };
  const second = { ...model(2), alternativeNames: ["Café"] };
  await store.transact(tx => tx.appendRevisions([row(first, 1), row(second, 2)]));
  const find = async (name, match = "exact") => sequences(await query(store, { kind: "name", name, match }));
  assert.deepEqual(await find("Cafe\u0301"), [1, 2]);
  assert.deepEqual(await find("CAFÉ"), [1]);
  assert.deepEqual(await find("café", "insensitive"), [1, 2]);
  for (const name of ["Cafe", "Caf", "Café ", "café"]) assert.deepEqual(await find(name), []);
  await store.transact(tx => tx.appendRevisions([row(renamed, 3)]));
  assert.deepEqual(await find("Only alias"), []);
  assert.deepEqual(await find("CAFÉ", "insensitive"), [2]);
  assert.deepEqual(await find("New"), [3]);
  assert.deepEqual(sequences(await query(store, type)), [2, 3]);
  assert.deepEqual((await query(store, head)).items, [row(renamed, 3)]);
  assert.deepEqual((await query(store, { kind: "revision", id: first.revisionId })).items, [row(first, 1)]);
  const prior = await query(store, { ...history, limit: 1 });
  assert.deepEqual(sequences(prior), [1]);
  assert.deepEqual(sequences(await query(store, { ...history, cursor: prior.nextCursor })), [3]);
});

test("snapshot isolation covers staged replacement, rollback, poisoned batch and ended handle", async () => {
  const store = createMemoryStore({ sourceWatermark: at });
  await store.transact(tx => tx.appendRevisions([row(base, 1)]));
  const prior = await query(store, type);
  const next = row(renamed, 2);
  await assert.rejects(store.transact(async tx => {
    await tx.appendRevisions([next]);
    assert.deepEqual(sequences(await tx.discover(type)), [2]);
    assert.equal((await tx.discover(history)).index.indexedThrough, 2);
    assert.deepEqual(await query(store, type), prior);
    throw new Error("rollback");
  }), /rollback/);
  await assert.rejects(store.transact(async tx => {
    await assert.rejects(tx.appendRevisions([next, next]), { code: "integrity" });
  }), { code: "integrity" });
  assert.deepEqual(await query(store, type), prior);
  assert.deepEqual(sequences(await query(store, history)), [1]);
  assert.deepEqual((await query(store, { kind: "name", name: renamed.name })).items, []);
  const ended = await store.read(async reader => {
    await store.transact(tx => tx.appendRevisions([next]));
    assert.deepEqual(await reader.discover(type), prior);
    assert.deepEqual(sequences(await reader.discover(history)), [1]);
    return reader;
  });
  await assert.rejects(ended.discover(type), { code: "unavailable" });
  assert.deepEqual(sequences(await query(store, type)), [2]);
  assert.deepEqual(sequences(await query(store, history)), [1, 2]);
});

test("exclusive, deterministic pages at default, max, exact end and changed limit", async () => {
  const store = createMemoryStore();
  const rows = Array.from({ length: 101 }, (_, i) => row(model(i + 1), i + 1));
  await store.transact(tx => tx.appendRevisions(rows));
  const first = await query(store, type);
  assert.deepEqual(first.items, rows.slice(0, 25));
  assert.deepEqual(await query(store, type), first);
  const rest = await query(store, { ...type, limit: 76, cursor: first.nextCursor });
  assert.deepEqual(rest.items, rows.slice(25));
  assert.equal(rest.nextCursor, null);
  const name = { kind: "name", name: base.name, limit: 100 };
  const hundred = await query(store, name);
  assert.deepEqual(hundred.items, rows.slice(0, 100));
  assert.deepEqual((await query(store, { ...name, cursor: hundred.nextCursor })).items, rows.slice(100));
  for (const other of [{ ...type, recordType: "artifact" }, history, name]) {
    await assert.rejects(query(store, { ...other, cursor: first.nextCursor }), invalid);
  }
  for (const other of [{ ...name, name: "Other" }, { ...name, match: "insensitive" }]) {
    await assert.rejects(query(store, { ...other, cursor: hundred.nextCursor }), invalid);
  }
  await assert.rejects(query(store, { ...type, cursor: first.nextCursor.replace(".25.", ".24.") }), invalid);
});

test("malformed input is rejected before lookup and unsupported stores never scan", async () => {
  const store = createMemoryStore();
  for (const value of [null, [], "head", {}, { kind: "other" }, { ...head, id: "\ud800" },
    { ...head, limit: 1 }, { ...history, id: " " }, { kind: "revision", id: "bad" },
    { ...type, recordType: "__proto__" }, { ...type, extra: true }, { kind: "name", name: "" },
    { kind: "name", name: "ok", match: "fuzzy" }, { kind: "inbound", id: "x" },
    { kind: "outbound", targetKind: "revision", id: base.modelId },
    ...[0, -1, 101, 1.5, NaN, Infinity, "2", null, undefined].map(limit => ({ ...type, limit })),
    ...["", "bad", "x".repeat(129), null, 2].map(cursor => ({ ...history, cursor }))]) {
    assert.throws(() => prepareDiscovery(value), invalid);
    await assert.rejects(query(store, value), invalid);
  }
  await assert.rejects(discover({ listRevisions: assert.fail }, type), { code: "unavailable" });
  assert.throws(() => createMemoryStore({ sourceWatermark: "2026-02-30T00:00:00.000Z" }), invalid);
});

test("one hop retains source revisions, separates target kinds and pages ties by ordinal", async () => {
  const store = createMemoryStore();
  const sourceId = id("source", 1);
  const first = { ...base, sources: ["asserted-by", "published-at"].map(relation => ({ relation, sourceId })) };
  const version = sample("model-version");
  await store.transact(tx => tx.appendRevisions([row(first, 1), row(version, 2), row(renamed, 3)]));
  const incoming = { kind: "inbound", targetKind: "subject", id: sourceId };
  const outgoing = { kind: "outbound", targetKind: "revision", id: first.revisionId };
  const one = await query(store, { ...incoming, limit: 1 });
  const two = await query(store, { ...incoming, cursor: one.nextCursor, limit: 1 });
  const both = [...one.items, ...two.items];
  assert.equal(two.nextCursor, null);
  assert.deepEqual(both.map(link => link.ordinal), [1, 2]);
  for (const link of both) {
    assert.match(link.field, /sourceId/);
    assert.equal(link.revisionId, first.revisionId);
    assert.equal(link.id, sourceId);
    assert.equal(link.kind, "subject");
  }
  assert.deepEqual((await query(store, outgoing)).items, both);
  const edge = await query(store, { ...outgoing, limit: 1 });
  assert.deepEqual(edge.items, one.items);
  assert.deepEqual((await query(store, { ...outgoing, cursor: edge.nextCursor })).items, two.items);
  both[0].field = "changed";
  assert.match((await query(store, incoming)).items[0].field, /sourceId/);
  await assert.rejects(query(store, { ...outgoing, cursor: one.nextCursor }), invalid);
  const prev = await query(store, { kind: "outbound", targetKind: "subject", id: base.modelId });
  assert.deepEqual(sequences(prev), [3]);
  assert.match(prev.items[0].field, /previousRevisionId/);
  assert.equal(prev.items[0].kind, "revision");
  assert.deepEqual((await query(store, { ...incoming, targetKind: "revision", id: base.revisionId })).items, prev.items);
  assert.deepEqual((await query(store, { ...incoming, id: base.revisionId })).items, []);
  assert.deepEqual(sequences(await query(store, { ...incoming, id: base.modelId })), [2]);
});

test("authorized archive import rebuilds the public index from revisions at an explicit source watermark", async () => {
  const actor = { id: "editor" };
  const grant = { id: "grant", actorId: actor.id, recordTypes: "*",
    actions: ["records.create", "records.revise", "archive.import", "archive.export"] };
  const authorizer = createAuthorizer([grant]);
  const options = store => ({ store, authorizer, clock: () => at });
  const store = createMemoryStore();
  const ops = createOperations(options(store));
  for (const record of [base, renamed]) {
    const request = {
      operationRef: record === base ? "create" : "revise",
      type: record === base ? "records.create" : "records.revise", records: [record],
      expectedHeads: { [record.modelId]: record.previousRevisionId ?? null },
    };
    assert.equal((await ops.write(actor, grant, request)).status, "succeeded");
  }
  const result = await createArchiveService(options(store)).exportArchive(actor, grant);
  assert.equal(result.status, "succeeded");
  const sourceWatermark = readArchive(result.archive).operations.at(-1).committedAt;
  const restored = createMemoryStore({ sourceWatermark });
  const service = createArchiveService(options(restored));
  assert.equal((await service.importArchive(actor, grant, result.archive)).status, "succeeded");
  for (const q of [head, type, history, { kind: "name", name: base.name }, { kind: "name", name: renamed.name },
    { kind: "inbound", targetKind: "revision", id: base.revisionId }]) {
    const expected = await query(store, q);
    assert.deepEqual(await query(restored, q), { ...expected, index: { updatedAt: at, indexedThrough: 2 } });
  }
});
