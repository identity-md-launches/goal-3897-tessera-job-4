// Structural-store compatibility of the shared discovery projection.
//
// The Store port checks structure only; canonical validation belongs to the
// write and archive services. The pinned base therefore accepts a partial
// model row, and the discovery index written in the same transaction must
// accept it too, without inventing names or weakening validation elsewhere.
import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalDigest, createArchiveService, createAuthorizer, createMemoryStore, createOperations,
  discover, subjectIdOf,
} from "../dist/persistence/index.js";
import { modelNameKey, projectDiscovery } from "../dist/persistence/discovery.js";
import { recordReferences } from "../dist/persistence/references.js";
import { id, sample } from "./support/canonical/index.mjs";

const at = "2026-01-02T03:04:05.006Z";
const invalid = { code: "invalid-request" };
const integrity = { code: "integrity" };
const partial = { recordType: "model", modelId: "structural-model", revisionId: "structural-revision" };

const row = (record, sequence, previousRevisionId = record.previousRevisionId ?? null) => ({
  sequence, subjectId: subjectIdOf(record), recordType: record.recordType, revisionId: record.revisionId,
  previousRevisionId, operationRef: "op-" + sequence, record, sha256: canonicalDigest(record),
});
const query = (store, q) => store.read(reader => discover(reader, q));
const sequences = page => page.items.map(item => item.sequence);
const find = async (store, name, match = "exact") => sequences(await query(store, { kind: "name", name, match }));
const type = { kind: "type", recordType: "model" };
const empty = { items: [], nextCursor: null, index: { updatedAt: null, indexedThrough: 0 } };

/** The projection the index derives from a row, without a stub of either input. */
const expectedProjection = (stored, names) => ({
  names: {
    exact: [...new Set(names.map(name => modelNameKey(name, "exact")))],
    insensitive: [...new Set(names.map(name => modelNameKey(name, "insensitive")))],
  },
  links: recordReferences(stored.record).map((reference, i) => ({
    sequence: stored.sequence, ordinal: i + 1, subjectId: stored.subjectId, revisionId: stored.revisionId, ...reference,
  })),
});

test("regression: the pinned base's partial model row is appended and discovered without a name", async () => {
  const stored = row(partial, 1);
  assert.deepEqual(projectDiscovery(stored), { names: { exact: [], insensitive: [] }, links: [] });
  const store = createMemoryStore();
  await store.transact(tx => tx.appendRevisions([stored]));
  assert.deepEqual(await store.read(reader => reader.head(partial.modelId)), {
    recordType: "model", subjectId: partial.modelId, revisionId: partial.revisionId, sequence: 1,
  });
  for (const q of [{ kind: "head", id: partial.modelId }, { kind: "history", id: partial.modelId }, type]) {
    const page = await query(store, q);
    assert.deepEqual(page.items, [stored]);
    assert.equal(page.index.indexedThrough, 1);
  }
  for (const name of ["undefined", "", "structural-model", "null"]) {
    const page = await query(store, { kind: "name", name, match: "insensitive" }).catch(error => error);
    assert.ok(page.code === "invalid-request" || page.items.length === 0, name);
  }
  // Query validation is unchanged: a structural revision ID is not a revision URN.
  await assert.rejects(query(store, { kind: "revision", id: partial.revisionId }), invalid);
  assert.deepEqual(await query(store, { kind: "outbound", targetKind: "subject", id: partial.modelId }), {
    ...empty, index: (await query(store, type)).index,
  });
});

test("structural null and scalar records remain readable without inferred names or links", async () => {
  const store = createMemoryStore();
  const values = [null, false, 42, "Alias", ["Alias"]];
  const rows = values.map((record, i) => ({
    ...row({ ...partial, modelId: id("model", i + 1), revisionId: id("revision", i + 1) }, i + 1),
    record, sha256: canonicalDigest(record),
  }));
  await store.transact(tx => tx.appendRevisions(rows));
  assert.deepEqual((await query(store, type)).items, rows);
  for (const stored of rows) {
    assert.deepEqual(projectDiscovery(stored), { names: { exact: [], insensitive: [] }, links: [] });
    assert.deepEqual((await query(store, { kind: "head", id: stored.subjectId })).items, [stored]);
    assert.deepEqual((await query(store, { kind: "outbound", targetKind: "subject", id: stored.subjectId })).items, []);
  }
  for (const name of ["null", "false", "42", "Alias"]) assert.deepEqual(await find(store, name), []);
});

test("mixed and non-array alternativeNames and a non-string name index only the string entries", async () => {
  const mixed = {
    ...partial, modelId: id("model", 1), revisionId: id("revision", 1), name: 42,
    alternativeNames: ["Alias", 3, null, {}, ["Nested"], "Cafe\u0301", "Alias", true],
  };
  // Projection alone also tolerates holes a store would never hold.
  assert.deepEqual(projectDiscovery({ ...row(partial, 1), record: { ...partial, alternativeNames: [undefined, "A"] } }).names,
    { exact: ["A"], insensitive: ["a"] });
  const solo = { ...partial, modelId: id("model", 2), revisionId: id("revision", 2), name: "Named", alternativeNames: "Solo" };
  const object = { ...partial, modelId: id("model", 3), revisionId: id("revision", 3), name: null, alternativeNames: { 0: "Obj" } };
  const rows = [row(mixed, 1), row(solo, 2), row(object, 3)];
  assert.deepEqual(projectDiscovery(rows[0]), expectedProjection(rows[0], ["Alias", "Cafe\u0301"]));
  assert.deepEqual(projectDiscovery(rows[1]), expectedProjection(rows[1], ["Named"]));
  assert.deepEqual(projectDiscovery(rows[2]), expectedProjection(rows[2], []));
  const store = createMemoryStore();
  await store.transact(tx => tx.appendRevisions(rows));
  assert.deepEqual(await find(store, "Alias"), [1]);
  assert.deepEqual(await find(store, "Café"), [1]);
  assert.deepEqual(await find(store, "CAFÉ", "insensitive"), [1]);
  assert.deepEqual(await find(store, "Named"), [2]);
  assert.deepEqual(await find(store, "named", "insensitive"), [2]);
  for (const name of ["42", "3", "null", "[object Object]", "Nested", "true", "undefined", "Solo", "Obj", "0"]) {
    assert.deepEqual(await find(store, name), [], name);
    assert.deepEqual(await find(store, name, "insensitive"), [], name);
  }
  assert.deepEqual(sequences(await query(store, type)), [1, 2, 3]);
  // The stored row is the record as given: tolerance never rewrites it.
  assert.deepEqual((await query(store, { kind: "head", id: mixed.modelId })).items, [rows[0]]);
});

test("valid canonical names keep their projection, and a partial head replaces a named one", async () => {
  const base = sample("model");
  const named = { ...base, name: "Cafe\u0301", alternativeNames: ["Café", "CAFÉ", "Only alias"] };
  const first = row(named, 1);
  assert.deepEqual(projectDiscovery(first), expectedProjection(first, [named.name, ...named.alternativeNames]));
  assert.deepEqual(projectDiscovery(first).names, {
    exact: ["Café", "CAFÉ", "Only alias"], insensitive: ["café", "only alias"],
  });
  const store = createMemoryStore();
  await store.transact(tx => tx.appendRevisions([first]));
  assert.deepEqual(await find(store, "Café"), [1]);
  assert.deepEqual(await find(store, "Cafe\u0301"), [1]);
  assert.deepEqual(await find(store, "ONLY ALIAS", "insensitive"), [1]);
  assert.deepEqual(await find(store, "Cafe"), []);
  const replaced = { ...partial, modelId: base.modelId, revisionId: id("revision", 9), previousRevisionId: base.revisionId };
  const second = row(replaced, 2);
  await store.transact(tx => tx.appendRevisions([second]));
  for (const name of ["Café", "CAFÉ", "Only alias"]) {
    assert.deepEqual(await find(store, name), [], name);
    assert.deepEqual(await find(store, name, "insensitive"), [], name);
  }
  assert.deepEqual((await query(store, { kind: "head", id: base.modelId })).items, [second]);
  assert.deepEqual(sequences(await query(store, { kind: "history", id: base.modelId })), [1, 2]);
  assert.deepEqual(sequences(await query(store, type)), [2]);
  assert.deepEqual((await query(store, { kind: "revision", id: base.revisionId })).items, [first]);
});

test("empty names are stored as given, indexed as strings and never matched by a query", async () => {
  const blank = { ...partial, name: "", alternativeNames: ["", " "] };
  const stored = row(blank, 1);
  assert.deepEqual(projectDiscovery(stored).names, { exact: ["", " "], insensitive: ["", " "] });
  const store = createMemoryStore();
  await store.transact(tx => tx.appendRevisions([stored]));
  for (const name of ["", " "]) await assert.rejects(query(store, { kind: "name", name }), invalid);
  assert.deepEqual((await query(store, { kind: "head", id: partial.modelId })).items, [stored]);
  assert.deepEqual(sequences(await query(store, type)), [1]);
});

test("NFC: decomposed and precomposed partial names share one key in both modes", async () => {
  const decomposed = { ...partial, name: "Cafe\u0301", alternativeNames: ["Café", "CAFE\u0301"] };
  const stored = row(decomposed, 1);
  assert.deepEqual(projectDiscovery(stored).names, { exact: ["Café", "CAFÉ"], insensitive: ["café"] });
  const store = createMemoryStore();
  await store.transact(tx => tx.appendRevisions([stored]));
  assert.deepEqual(await find(store, "Café"), [1]);
  assert.deepEqual(await find(store, "Cafe\u0301"), [1]);
  assert.deepEqual(await find(store, "CAFÉ"), [1]);
  assert.deepEqual(await find(store, "cafe\u0301", "insensitive"), [1]);
  assert.deepEqual(await find(store, "Cafe"), []);
  assert.deepEqual(await find(store, "Café "), []);
});

test("partial rows carry their real references in both directions", async () => {
  const prior = id("revision", 7);
  const linked = {
    ...partial, previousRevisionId: prior,
    sources: [{ relation: "asserted-by", sourceId: "source-1" }, null, { relation: "published-at" }, { sourceId: "source-1" }],
    alternativeNames: [null, "Alias"],
  };
  const stored = row(linked, 1);
  const projection = projectDiscovery(stored);
  assert.deepEqual(projection, expectedProjection(stored, ["Alias"]));
  assert.deepEqual(projection.links.map(link => [link.ordinal, link.field, link.kind, link.id]), [
    [1, "/previousRevisionId", "revision", prior],
    [2, "/sources/0/sourceId", "subject", "source-1"],
    [3, "/sources/3/sourceId", "subject", "source-1"],
  ]);
  const store = createMemoryStore();
  await store.transact(tx => tx.appendRevisions([stored]));
  assert.deepEqual((await query(store, { kind: "outbound", targetKind: "subject", id: partial.modelId })).items, projection.links);
  assert.deepEqual((await query(store, { kind: "inbound", targetKind: "subject", id: "source-1" })).items, projection.links.slice(1));
  assert.deepEqual((await query(store, { kind: "inbound", targetKind: "revision", id: prior })).items, projection.links.slice(0, 1));
  assert.deepEqual((await query(store, { kind: "inbound", targetKind: "subject", id: prior })).items, []);
  assert.deepEqual(await find(store, "Alias"), [1]);
});

test("a rolled-back or poisoned transaction with partial models leaves the index unchanged", async () => {
  const store = createMemoryStore({ sourceWatermark: at });
  const named = { ...partial, name: "Visible" };
  await store.transact(tx => tx.appendRevisions([row(named, 1)]));
  const before = await query(store, type);
  assert.deepEqual(before.index, { updatedAt: at, indexedThrough: 1 });
  const later = { ...partial, modelId: "other-model", revisionId: "other-revision", name: "Hidden", alternativeNames: [7, "Alias"] };
  const next = row(later, 2);
  await assert.rejects(store.transact(async tx => {
    await tx.appendRevisions([next]);
    assert.deepEqual(sequences(await tx.discover(type)), [1, 2]);
    assert.deepEqual(sequences(await tx.discover({ kind: "name", name: "Alias" })), [2]);
    assert.deepEqual(await query(store, type), before);
    throw new Error("rollback");
  }), /rollback/);
  await assert.rejects(store.transact(async tx => {
    await assert.rejects(tx.appendRevisions([next, { ...next, sequence: 3, sha256: "0".repeat(64) }]), integrity);
  }), integrity);
  await assert.rejects(store.transact(tx => tx.appendRevisions([next, next])), integrity);
  assert.deepEqual(await query(store, type), before);
  assert.deepEqual(await find(store, "Visible"), [1]);
  for (const name of ["Hidden", "Alias"]) assert.deepEqual(await find(store, name), []);
  assert.deepEqual((await query(store, { kind: "head", id: later.modelId })).items, []);
  assert.deepEqual(await store.read(reader => reader.counts()), { revisions: 1, subjects: 1, operations: 0, events: 0 });
});

test("canonical write and archive services still reject malformed models", async () => {
  const actor = { id: "editor" };
  const grant = {
    id: "grant", actorId: actor.id, recordTypes: "*",
    actions: ["records.create", "records.revise", "archive.import", "archive.export"],
  };
  const authorizer = createAuthorizer([grant]);
  const store = createMemoryStore();
  const ops = createOperations({ store, authorizer, clock: () => at });
  const valid = sample("model");
  const malformed = [
    partial,
    { ...valid, name: 42 },
    { ...valid, name: "" },
    { ...valid, alternativeNames: "Solo" },
    { ...valid, alternativeNames: ["Alias", 3] },
  ];
  for (const [i, record] of malformed.entries()) {
    const result = await ops.write(actor, grant, {
      operationRef: "create-" + i, type: "records.create", records: [record], expectedHeads: { [record.modelId]: null },
    });
    assert.equal(result.status, "invalid", JSON.stringify(record));
    assert.equal(result.error.code, "invalid-record");
  }
  assert.deepEqual(await query(store, type), empty);
  const accepted = await ops.write(actor, grant, {
    operationRef: "create-ok", type: "records.create", records: [valid], expectedHeads: { [valid.modelId]: null },
  });
  assert.equal(accepted.status, "succeeded");
  assert.deepEqual(await find(store, valid.name), [1]);

  // An archive holding a structural row is not importable through the archive service.
  const structural = createMemoryStore();
  await structural.transact(tx => tx.appendRevisions([row(partial, 1)]));
  const exported = await createArchiveService({ store: structural, authorizer, clock: () => at }).exportArchive(actor, grant);
  if (exported.status === "succeeded") {
    const target = createMemoryStore();
    const imported = await createArchiveService({ store: target, authorizer, clock: () => at }).importArchive(actor, grant, exported.archive);
    assert.notEqual(imported.status, "succeeded");
    assert.deepEqual(await query(target, type), empty);
  } else {
    assert.notEqual(exported.status, "succeeded");
  }
});
