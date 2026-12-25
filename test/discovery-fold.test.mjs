// Case-insensitive model names on the memory store. The same rule runs on PGlite
// and live PostgreSQL through support/persistence/discovery-conformance.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { canonicalDigest, createMemoryStore, discover, subjectIdOf } from "../dist/persistence/index.js";
import { modelNameKey, projectDiscovery } from "../dist/persistence/discovery.js";
import { id, sample } from "./support/canonical/index.mjs";

const base = sample("model");
const model = (n, name, alternativeNames = []) =>
  ({ ...base, modelId: id("model", n), revisionId: id("revision", n), name, alternativeNames });
const row = (record, sequence) => ({
  sequence, subjectId: subjectIdOf(record), recordType: record.recordType, revisionId: record.revisionId,
  previousRevisionId: record.previousRevisionId ?? null, operationRef: "op-" + sequence,
  record, sha256: canonicalDigest(record),
});
const query = (store, q) => store.read(reader => discover(reader, q));
const named = (name, match = "insensitive") => ({ kind: "name", name, match });
const sequences = page => page.items.map(item => item.sequence);
const invalid = { code: "invalid-request" };

async function storeOf(...records) {
  const store = createMemoryStore();
  await store.transact(tx => tx.appendRevisions(records.map((record, i) => row(record, i + 1))));
  const find = async (name, match) => sequences(await query(store, named(name, match)));
  return { store, find };
}

// Store every spelling as its own model: each one must find all of them
// ignoring case, and only itself exactly.
async function foldsTogether(spellings) {
  const { find } = await storeOf(...spellings.map((name, i) => model(i + 1, name)), model(90, "Unrelated"));
  const all = spellings.map((_, i) => i + 1);
  for (const [i, name] of spellings.entries()) {
    assert.deepEqual(await find(name), all, name);
    assert.deepEqual(await find(name, "exact"), [i + 1], name);
  }
}

test("both small sigmas and the capital find each other, in any position", async () => {
  await foldsTogether(["Σ", "σ", "ς"]);
  await foldsTogether(["ΟΔΟΣ", "οδος", "οδοσ", "Οδος"]);
  await foldsTogether(["ΣΑΣ-1", "σας-1", "σασ-1", "ςας-1"]);
});

test("ß, ẞ and SS find each other", async () => {
  await foldsTogether(["ß", "ẞ", "SS", "ss", "Ss"]);
  await foldsTogether(["Straße", "STRAẞE", "STRASSE", "strasse"]);
});

test("composed and decomposed accents share a key in both modes; accents still count", async () => {
  // The Greek letter expands to three code points in upper case and must recompose.
  for (const [composed, upper] of [["Café", "CAFÉ"], ["ΐ", "\u03aa\u0301"], ["ǰ", "J\u030c"], ["ǖ", "Ǖ"]]) {
    const decomposed = composed.normalize("NFD");
    assert.notEqual(decomposed, composed);
    const { find } = await storeOf(model(1, composed), model(2, decomposed), model(3, upper));
    for (const name of [composed, decomposed]) assert.deepEqual(await find(name, "exact"), [1, 2], composed);
    assert.deepEqual(await find(upper, "exact"), [3], composed);
    for (const name of [composed, decomposed, upper, upper.normalize("NFD")]) {
      assert.deepEqual(await find(name), [1, 2, 3], composed);
    }
    assert.deepEqual(await find(decomposed.replace(/\p{M}/gu, "")), [], composed);
  }
});

test("the rule also joins dotless i with i and the fi ligature with fi, but nothing fuzzy", async () => {
  await foldsTogether(["ı", "i", "I"]);
  await foldsTogether(["ﬁne", "fine", "FINE"]);
  const { find } = await storeOf(model(1, "Straße"), model(2, "Οδος"), model(3, "İ"));
  for (const name of ["Strase", "Strass", "Straße ", "trasse", "Οδο", "Οδός", "i"]) {
    assert.deepEqual(await find(name), [], name);
  }
});

test("keys are the stated rule, exact keys are NFC only, and each model has one posting per key", () => {
  for (const [name, key] of [["Σ", "σ"], ["ς", "σ"], ["ΟΔΟΣ", "οδος"], ["οδοσ", "οδος"], ["ẞ", "ss"], ["ß", "ss"],
    ["CAFE\u0301", "café"], ["ı", "i"], ["ﬁ", "fi"], ["İ", "i\u0307"]]) {
    assert.equal(modelNameKey(name, "insensitive"), key, name);
    assert.equal(modelNameKey(key, "insensitive"), key, name);
    assert.equal(modelNameKey(name, "exact"), name.normalize("NFC"), name);
  }
  const record = model(1, "Straße", ["STRASSE", "STRAẞE", "Σ", "ς"]);
  assert.deepEqual(projectDiscovery(row(record, 1)).names, {
    exact: ["Straße", "STRASSE", "STRAẞE", "Σ", "ς"], insensitive: ["strasse", "σ"],
  });
});

test("a name and another model's alias that fold alike page together in stored order", async () => {
  // The alias is stored first, so ranking names above aliases would change the order.
  const records = [
    model(1, "Alias holder", ["STRASSE", "Straße"]), model(2, "Unrelated"), model(3, "Straße"),
  ];
  const { store, find } = await storeOf(...records);
  for (const name of ["straße", "STRASSE", "STRAẞE"]) {
    const whole = await query(store, named(name));
    assert.deepEqual(whole.items, [row(records[0], 1), row(records[2], 3)]);
    assert.equal(whole.nextCursor, null);
    const first = await query(store, { ...named(name), limit: 1 });
    assert.deepEqual(first.items, [row(records[0], 1)]);
    assert.equal(typeof first.nextCursor, "string");
    const last = await query(store, { ...named(name), limit: 1, cursor: first.nextCursor });
    assert.deepEqual(last.items, [row(records[2], 3)]);
    assert.equal(last.nextCursor, null);
  }
  assert.deepEqual(await find("Straße", "exact"), [1, 3]);
  assert.deepEqual(await find("STRASSE", "exact"), [1]);
  assert.deepEqual(await find("straße", "exact"), []);
});

test("a cursor continues any spelling of its key and is refused on another name or mode", async () => {
  const { store } = await storeOf(model(1, "Straße"), model(2, "STRASSE"), model(3, "Strase"), model(4, "STRASE"));
  const { nextCursor: cursor } = await query(store, { ...named("Straße"), limit: 1 });
  assert.equal(typeof cursor, "string");
  assert.deepEqual(sequences(await query(store, { ...named("STRAẞE"), cursor })), [2]);
  for (const other of [named("Strase"), named("Straßen"), named("Straße", "exact"), named("strasse", "exact")]) {
    await assert.rejects(query(store, { ...other, cursor }), invalid);
  }
});

test("a revision removes the folded names of the previous head", async () => {
  const { store, find } = await storeOf(model(1, "Straße", ["ΟΔΟΣ"]), model(2, "STRASSE"));
  const next = { ...model(1, "ς"), revisionId: id("revision", 3), previousRevisionId: id("revision", 1) };
  await store.transact(tx => tx.appendRevisions([row(next, 3)]));
  assert.deepEqual(await find("straße"), [2]);
  assert.deepEqual(await find("οδοσ"), []);
  assert.deepEqual(await find("Σ"), [3]);
});
