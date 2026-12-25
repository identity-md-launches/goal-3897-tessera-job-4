import assert from "node:assert/strict";
import {
  createArchiveService, createAuthorizer, createMemoryStore, createOperations, discover, subjectIdOf,
} from "../../../dist/persistence/index.js";
import { id, sample } from "../canonical/index.mjs";

const base = sample("model");
const model = n => ({ ...base, modelId: id("model", n), revisionId: id("revision", n) });
const renamed = {
  ...base, revisionId: id("revision", 3), previousRevisionId: base.revisionId,
  name: "After", alternativeNames: ["Current alias"],
};
const head = { kind: "head", id: base.modelId };
const history = { kind: "history", id: base.modelId };
const original = { kind: "revision", id: base.revisionId };
const models = { kind: "type", recordType: "model" };
const named = (name, match = "exact") => ({ kind: "name", name, match });
const inbound = (targetKind, id) => ({ kind: "inbound", targetKind, id });
const outbound = (targetKind, id) => ({ kind: "outbound", targetKind, id });
const read = (store, query) => store.read(reader => discover(reader, query));
const invalid = { code: "invalid-request" };

function checkIndex(index, through) {
  assert.equal(index.indexedThrough, through);
  if (through === 0) assert.equal(index.updatedAt, null);
  else assert.equal(new Date(index.updatedAt).toISOString(), index.updatedAt);
}

async function complete(reader, query, items, through) {
  const page = await discover(reader, query);
  checkIndex(page.index, through);
  assert.deepEqual(page, { items, nextCursor: null, index: page.index }, JSON.stringify(query));
}

// Bound the walk by the expected pages, even if a broken cursor repeats forever.
async function walk(reader, query, limits, expected, through) {
  let offset = 0;
  let cursor;
  for (const limit of limits) {
    const request = { ...query };
    if (limit !== undefined) request.limit = limit;
    if (cursor !== undefined) request.cursor = cursor;
    const page = await discover(reader, request);
    checkIndex(page.index, through);
    assert.deepEqual(await discover(reader, request), page);
    const end = Math.min(offset + (limit ?? 25), expected.length);
    assert.deepEqual(page.items, expected.slice(offset, end));
    offset = end;
    cursor = page.nextCursor;
    if (offset === expected.length) {
      assert.equal(cursor, null);
      return;
    }
    assert.equal(typeof cursor, "string");
    assert.ok(cursor.length > 0);
  }
  assert.fail("expected the final page");
}

const actor = { id: "editor" };
const grant = {
  id: "edit", actorId: actor.id, recordTypes: "*",
  actions: ["records.create", "records.revise", "archive.export", "archive.import"],
};
const authorizer = createAuthorizer([grant]);
const options = store => ({ store, authorizer, clock: () => "2026-01-02T03:04:05.000Z" });
const request = record => ({
  operationRef: record.previousRevisionId ? "revise" : "create",
  type: record.previousRevisionId ? "records.revise" : "records.create",
  records: [record], expectedHeads: { [record.modelId]: record.previousRevisionId ?? null },
});

async function exportArchive(store) {
  const result = await createArchiveService(options(store)).exportArchive(actor, grant);
  assert.equal(result.status, "succeeded", JSON.stringify(result.error));
  return result.archive;
}

export function discoveryConformance(it, { dump, revisionRow, reopen }) {
  const row = (sequence, record) => revisionRow(sequence, {
    record, subjectId: subjectIdOf(record), revisionId: record.revisionId,
    previousRevisionId: record.previousRevisionId ?? null,
  });
  const first = row(1, base);
  const next = row(2, renamed);

  it("discovery preserves structural model rows without inventing a missing name", async store => {
    // The raw append port checks structure. Validated writes still require a model name.
    const partial = row(1, { recordType: "model", modelId: base.modelId, revisionId: base.revisionId });
    await store.transact(tx => tx.appendRevisions([partial]));
    await store.read(async reader => {
      await complete(reader, head, [partial], 1);
      await complete(reader, models, [partial], 1);
      await complete(reader, named("undefined"), [], 1);
      await complete(reader, named(base.modelId), [], 1);
    });
  });

  it("discovery returns empty pages for empty indexes and missing keys", async store => {
    const misses = [head, original, history, models, named(base.name),
      inbound("subject", base.modelId), outbound("revision", base.revisionId)];
    await store.read(async reader => {
      for (const query of misses) await complete(reader, query, [], 0);
    });
    await store.transact(tx => tx.appendRevisions([row(1, sample("model-version"))]));
    await store.read(async reader => {
      for (const query of [head, original, history, models, named(base.name),
        inbound("revision", base.revisionId), outbound("subject", base.modelId)]) {
        await complete(reader, query, [], 1);
      }
    });
  });

  it("discovery matches NFC names and aliases once per head without ranking or fuzzy search", async store => {
    const a = row(1, { ...base, name: "Former", alternativeNames: ["Cafe\u0301", "CAFÉ", "Old alias"] });
    const b = row(2, { ...model(2), name: "Café", alternativeNames: ["Cafe\u0301"] });
    const c = row(3, renamed);
    await store.transact(tx => tx.appendRevisions([a, b]));
    await store.read(async reader => {
      for (const query of [named("Café"), { kind: "name", name: "Cafe\u0301" }, named("café", "insensitive")]) {
        await complete(reader, query, [a, b], 2);
      }
      await complete(reader, named("CAFÉ"), [a], 2);
      for (const name of ["café", "Caf", "Cafe", "Café ", "Cafè"]) {
        await complete(reader, named(name), [], 2);
      }
      await complete(reader, named("Old alias"), [a], 2);
    });
    await store.transact(tx => tx.appendRevisions([c]));
    await store.read(async reader => {
      await complete(reader, head, [c], 3);
      await complete(reader, original, [a], 3);
      await complete(reader, history, [a, c], 3);
      await walk(reader, history, [1, 1], [a, c], 3);
      await complete(reader, models, [b, c], 3);
      await complete(reader, named("Former"), [], 3);
      await complete(reader, named("Old alias", "insensitive"), [], 3);
      await complete(reader, named("CAFÉ", "insensitive"), [b], 3);
      await complete(reader, named("Current alias"), [c], 3);
      await complete(reader, named(renamed.name), [c], 3);
    });
  });

  it("discovery ignores case across sigma, sharp s and accent forms while exact mode does not", async store => {
    const groups = [["Σ", "σ", "ς"], ["ΟΔΟΣ", "οδος", "οδοσ"], ["Straße", "STRAẞE", "STRASSE"], ["ß", "ẞ", "SS"],
      ["ı", "i", "I"], ["ﬁne", "FINE", "fine"]];
    const spellings = groups.flat();
    const rows = spellings.map((name, i) => row(i + 1, { ...model(i + 1), name, alternativeNames: [] }));
    const composed = row(rows.length + 1, { ...model(101), name: "Émile ΐ", alternativeNames: [] });
    const decomposed = row(rows.length + 2,
      { ...model(102), name: "Émile ΐ".normalize("NFD"), alternativeNames: ["ÉMILE \u03aa\u0301"] });
    const all = [...rows, composed, decomposed];
    await store.transact(tx => tx.appendRevisions(all));
    await store.read(async reader => {
      for (const group of groups) {
        const matches = rows.filter((_, i) => group.includes(spellings[i]));
        for (const name of group) {
          await complete(reader, named(name, "insensitive"), matches, all.length);
          await complete(reader, named(name), [rows[spellings.indexOf(name)]], all.length);
        }
      }
      for (const name of ["Émile ΐ", "Émile ΐ".normalize("NFD")]) {
        await complete(reader, named(name), [composed, decomposed], all.length);
        await complete(reader, named(name, "insensitive"), [composed, decomposed], all.length);
      }
      await complete(reader, named("ÉMILE \u03aa\u0301"), [decomposed], all.length);
      await complete(reader, named("émile \u03aa\u0301", "insensitive"), [composed, decomposed], all.length);
      for (const name of ["Emile ΐ", "Strase", "Οδο", "s"]) {
        await complete(reader, named(name, "insensitive"), [], all.length);
      }
    });
  });

  it("discovery pages names and aliases that fold alike in stored order and binds cursors to the fold", async store => {
    const a = row(1, { ...model(1), name: "Alias holder", alternativeNames: ["STRASSE", "Straße"] });
    const other = row(2, { ...model(2), name: "Strase", alternativeNames: [] });
    const b = row(3, { ...model(3), name: "Straße", alternativeNames: [] });
    await store.transact(tx => tx.appendRevisions([a, other, b]));
    await store.read(async reader => {
      for (const name of ["straße", "STRASSE", "STRAẞE"]) {
        await walk(reader, named(name, "insensitive"), [1, 1], [a, b], 3);
      }
      await complete(reader, named("STRASSE"), [a], 3);
      await complete(reader, named("straße"), [], 3);
    });
    const { nextCursor: cursor } = await read(store, { ...named("Straße", "insensitive"), limit: 1 });
    assert.equal(typeof cursor, "string");
    assert.deepEqual((await read(store, { ...named("STRASSE", "insensitive"), cursor })).items, [b]);
    for (const query of [named("Strase", "insensitive"), named("Straße"), named("strasse")]) {
      await assert.rejects(read(store, { ...query, cursor }), invalid);
    }
  });

  it("discovery pages by sequence with exclusive cursors, lookahead and changing limits", async store => {
    const rows = Array.from({ length: 101 }, (_, i) => row(i + 1, model(i + 1)));
    await store.transact(tx => tx.appendRevisions(rows.slice(0, 100)));
    await store.read(async reader => {
      await complete(reader, { ...models, limit: 100 }, rows.slice(0, 100), 100);
      await walk(reader, models, Array(4).fill(undefined), rows.slice(0, 100), 100);
    });
    await store.transact(tx => tx.appendRevisions(rows.slice(100)));
    await store.read(async reader => {
      await walk(reader, models, [undefined, 1, 50, 25], rows, 101);
      await walk(reader, named(base.name), [100, 1], rows, 101);
    });
  });

  it("discovery rejects invalid queries and malformed or mismatched continuations", async store => {
    await store.transact(tx => tx.appendRevisions([first, row(2, model(2))]));
    const query = named(base.name);
    const { nextCursor: cursor } = await read(store, { ...query, limit: 1 });
    assert.ok(cursor);
    for (const bad of [
      ...[0, 101, 1.5, "1"].map(limit => ({ ...models, limit })),
      ...["", "bad", cursor + "x", null].map(cursor => ({ ...query, cursor })),
      { ...models, cursor }, { ...query, match: "insensitive", cursor }, { ...named("Other"), cursor },
      { ...head, limit: 1 }, { ...original, id: "bad" }, { ...history, id: "" },
      named("x", "fuzzy"), named(" "), { kind: "type", recordType: "unknown" },
      inbound("revision", base.modelId), outbound("unknown", base.modelId),
    ]) await assert.rejects(read(store, bad), invalid);
  });

  it("discovery follows only recorded one-hop links, retaining repeated and historical sources", async store => {
    const sourceId = id("source", 1);
    const sources = ["asserted-by", "published-at"].map(relation => ({ sourceId, relation }));
    const version = row(2, sample("model-version"));
    // A name that happens to equal a stored ID is still text.
    const a = row(1, { ...base, sources, name: version.subjectId });
    const c = row(3, { ...renamed, sources: sources.slice(0, 1) });
    await store.transact(tx => tx.appendRevisions([a, version, c]));
    const link = ({ sequence, subjectId, revisionId }, ordinal, field, kind, id) =>
      ({ sequence, subjectId, revisionId, ordinal, field, kind, id });
    const old = [
      link(a, 1, "/sources/0/sourceId", "subject", sourceId),
      link(a, 2, "/sources/1/sourceId", "subject", sourceId),
    ];
    const parent = link(version, 1, "/modelId", "subject", a.subjectId);
    const previous = link(c, 1, "/previousRevisionId", "revision", a.revisionId);
    const current = link(c, 2, "/sources/0/sourceId", "subject", sourceId);
    const incoming = inbound("subject", sourceId);
    const outgoing = outbound("revision", a.revisionId);
    await store.read(async reader => {
      // The version points to the model, never transitively to its source.
      await complete(reader, outbound("subject", version.subjectId), [parent], 3);
      await complete(reader, inbound("subject", version.subjectId), [], 3);
      await complete(reader, inbound("subject", a.subjectId), [parent], 3);
      await complete(reader, inbound("revision", a.revisionId), [previous], 3);
      await complete(reader, inbound("subject", a.revisionId), [], 3);
      await complete(reader, outbound("subject", a.revisionId), [], 3);
      await complete(reader, outbound("subject", a.subjectId), [previous, current], 3);
      await complete(reader, outgoing, old, 3);
      await complete(reader, incoming, [...old, current], 3);
      await walk(reader, incoming, [1, 1, 1], [...old, current], 3);
      await walk(reader, outgoing, [1, 1], old, 3);
      const page = await discover(reader, incoming);
      page.items[0].field = "/changed";
      await complete(reader, incoming, [...old, current], 3);
    });
    const { nextCursor: cursor } = await read(store, { ...incoming, limit: 1 });
    for (const other of [outgoing, inbound("subject", a.subjectId), inbound("revision", a.revisionId)]) {
      await assert.rejects(read(store, { ...other, cursor }), invalid);
    }
  });

  it("discovery reads staged writes, detaches results and closes snapshot handles", async store => {
    const ended = await store.transact(async tx => {
      await tx.appendRevisions([first]);
      await complete(tx, head, [first], 1);
      await tx.appendRevisions([next]);
      await complete(tx, history, [first, next], 2);
      await complete(tx, head, [next], 2);
      await complete(tx, named(base.name), [], 2);
      await complete(tx, named(renamed.name), [next], 2);
      return tx;
    });
    const closed = { code: "unavailable" };
    await assert.rejects(discover(ended, models), closed);
    const reader = await store.read(async reader => {
      const page = await discover(reader, head);
      const saved = structuredClone(page);
      page.items[0].record.alternativeNames[0] = "changed";
      page.items.length = 0;
      page.index.indexedThrough = 50;
      assert.deepEqual(await discover(reader, head), saved);
      await complete(reader, history, [first, next], 2);
      return reader;
    });
    await assert.rejects(discover(reader, head), closed);
    assert.deepEqual((await read(store, models)).items, [next]);
  });

  it("discovery rolls back projections and freshness on thrown and caught append failures", async store => {
    await store.transact(tx => tx.appendRevisions([first]));
    const before = await read(store, head);
    const unchanged = () => store.read(async reader => {
      assert.deepEqual(await discover(reader, head), before);
      await complete(reader, history, [first], 1);
      await complete(reader, models, [first], 1);
      await complete(reader, named(base.name), [first], 1);
      await complete(reader, named(renamed.name), [], 1);
      await complete(reader, inbound("revision", first.revisionId), [], 1);
    });
    await assert.rejects(store.transact(async tx => {
      await tx.appendRevisions([next]);
      await complete(tx, head, [next], 2);
      throw new Error("cancel discovery write");
    }), /cancel discovery write/);
    await unchanged();
    const integrity = { code: "integrity" };
    await assert.rejects(store.transact(async tx => {
      await tx.appendRevisions([next]);
      await assert.rejects(tx.appendRevisions([next]), integrity);
      await assert.rejects(discover(tx, history), integrity);
    }), integrity);
    await unchanged();
  });

  it("discovery is public while creation and revision still require the issued grant", async store => {
    const operations = createOperations(options(store));
    for (const record of [base, renamed]) {
      const before = await store.read(dump);
      for (const bad of [undefined, { ...grant }]) {
        const denied = await operations.write(actor, bad, request(record));
        assert.equal(denied.status, "denied");
        assert.deepEqual(await store.read(dump), before);
      }
      assert.equal((await read(store, head)).index.indexedThrough, before.counts.revisions);
      const result = await operations.write(actor, grant, request(record));
      assert.equal(result.status, "succeeded", JSON.stringify(result.error));
      assert.deepEqual((await read(store, head)).items.map(item => item.record), [record]);
    }
  });

  it("discovery rebuilds from authorized archive import and preserves canonical data", async store => {
    // Live open() reuses the case's schema. Produce portable input independently,
    // leaving the actual adapter under test empty for import and re-export.
    const source = createMemoryStore();
    let archive, expected;
    try {
      const ops = createOperations(options(source));
      for (const record of [base, renamed]) {
        const result = await ops.write(actor, grant, request(record));
        assert.equal(result.status, "succeeded", JSON.stringify(result.error));
      }
      archive = await exportArchive(source);
      expected = await source.read(dump);
    } finally {
      await source.close();
    }
    await store.read(reader => complete(reader, models, [], 0));
    const service = createArchiveService(options(store));
    const result = await service.importArchive(actor, grant, archive);
    assert.equal(result.status, "succeeded", JSON.stringify(result.error));
    assert.deepEqual(await store.read(dump), expected);
    assert.deepEqual(await exportArchive(store), archive);
    const [a, b] = expected.revisions;
    const edge = {
      sequence: 2, ordinal: 1, subjectId: b.subjectId, revisionId: b.revisionId,
      field: "/previousRevisionId", kind: "revision", id: a.revisionId,
    };
    await store.read(async reader => {
      await complete(reader, head, [b], 2);
      await complete(reader, original, [a], 2);
      await complete(reader, history, [a, b], 2);
      await complete(reader, models, [b], 2);
      await complete(reader, named(base.name), [], 2);
      await complete(reader, named("Current alias"), [b], 2);
      await complete(reader, inbound("revision", a.revisionId), [edge], 2);
      await complete(reader, outbound("subject", b.subjectId), [edge], 2);
    });
  });

  if (reopen) {
    it("discovery survives reopening with the same history, aliases and links", async (store, restart) => {
      await store.transact(tx => tx.appendRevisions([first, next]));
      const before = await store.read(dump);
      const reopened = await restart();
      assert.deepEqual(await reopened.read(dump), before);
      await reopened.read(async reader => {
        await complete(reader, history, [first, next], 2);
        await complete(reader, named("Current alias"), [next], 2);
        await complete(reader, inbound("revision", base.revisionId), [{
          sequence: 2, ordinal: 1, subjectId: base.modelId, revisionId: renamed.revisionId,
          field: "/previousRevisionId", kind: "revision", id: base.revisionId,
        }], 2);
      });
    });
  }
}
