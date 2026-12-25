// Behavior every Store adapter must share. Run it with
//   storeConformance(test, { name, open, reopen? })
// open() resolves to an empty store; reopen(store), for durable adapters only,
// closes it and opens the same database again.
//
// Nothing here needs a read and a transact to run at the same time, or a
// transact inside a transact, so a single-connection engine can pass it.
import assert from "node:assert/strict";
import { discoveryConformance } from "./discovery-conformance.mjs";
import { validationWrites } from "./validation-writes.mjs";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

const MAX_PAGE = 10_000;
const AT = "2026-01-02T03:04:05.000Z";

// Canonical text of the plain fixtures below (ASCII member names, finite numbers).
const canonical = (value) =>
  value === null || typeof value !== "object" ? JSON.stringify(value)
    : Array.isArray(value) ? `[${value.map(canonical).join(",")}]`
      : `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`;
const sha256 = (value) => createHash("sha256").update(canonical(value)).digest("hex");

export function revisionRow(sequence, { subjectId = `subject-${sequence}`, revisionId = `revision-${sequence}`,
  previousRevisionId = null, operationRef = `op-${sequence}`, extra = {},
  record = {
    recordType: "artifact", artifactId: subjectId, revisionId,
    ...(previousRevisionId === null ? {} : { previousRevisionId }), ...extra,
  } } = {}) {
  return {
    sequence, recordType: record.recordType, subjectId, revisionId, previousRevisionId, operationRef,
    sha256: sha256(record), record,
  };
}

const refOf = ({ recordType, subjectId, revisionId, previousRevisionId }) =>
  ({ recordType, subjectId, revisionId, previousRevisionId });

export function eventRow(sequence, row) {
  return {
    sequence, operationRef: row.operationRef, actorId: "actor", capabilityId: "capability",
    type: row.previousRevisionId === null ? "record.created" : "record.revised",
    target: refOf(row), at: AT, outcome: "succeeded", evidenceRef: null,
  };
}

export function ledgerRow(sequence, rows, firstEvent) {
  return {
    sequence, operationRef: rows[0].operationRef,
    type: rows[0].previousRevisionId === null ? "records.create" : "records.revise",
    actorId: "actor", capabilityId: "capability", requestDigest: sha256(rows.map((r) => r.record)),
    committedAt: AT, revisions: rows.map(refOf), events: { first: firstEvent, last: firstEvent + rows.length - 1 },
  };
}

/** Appends one whole operation (revision, event, ledger row) after whatever tx holds. */
export async function writeOne(tx, options) {
  const counts = await tx.counts();
  const row = revisionRow(counts.revisions + 1, options);
  const event = eventRow(counts.events + 1, row);
  const entry = ledgerRow(counts.operations + 1, [row], event.sequence);
  await tx.appendRevisions([row]);
  await tx.appendEvents([event]);
  await tx.appendOperation(entry);
  return { row, event, entry };
}

/** Everything a reader can list, plus the counts and every head. */
export async function dump(reader) {
  const revisions = await reader.listRevisions(0, MAX_PAGE);
  const heads = await reader.heads(revisions.map((r) => r.subjectId));
  return {
    counts: await reader.counts(),
    revisions,
    operations: await reader.listOperations(0, MAX_PAGE),
    events: await reader.listEvents(0, MAX_PAGE),
    heads: [...heads.values()].sort((a, b) => a.sequence - b.sequence),
  };
}

const failsWith = (code) => (error) => {
  assert.equal(error?.name, "PersistenceError");
  assert.equal(error.code, code);
  return true;
};

const EMPTY = { revisions: 0, subjects: 0, operations: 0, events: 0 };
const READS = [
  ["counts"], ["head", "s"], ["heads", ["s"]], ["revision", "r"], ["existingRevisions", ["r"]], ["operation", "o"],
  ["listRevisions", 0, 1], ["listOperations", 0, 1], ["listEvents", 0, 1],
];
const WRITES = [["appendRevisions", []], ["appendOperation", {}], ["appendEvents", []]];

export function storeConformance(test, { name, open, reopen }) {
  const it = (title, body) => test(`${name}: ${title}`, { timeout: 60_000 }, async () => {
    let store = await open();
    try {
      await body(store, async () => { store = await reopen(store); return store; });
    } finally {
      await store.close();
    }
  });
  const snapshot = (store) => store.read(dump);
  validationWrites(it, { dump, writeOne });
  discoveryConformance(it, { dump, revisionRow, reopen });

  it("an empty store has nothing", async (store) => {
    await store.read(async (r) => {
      assert.deepEqual(await r.counts(), EMPTY);
      assert.equal(await r.head("subject-1"), null);
      assert.equal(await r.revision("revision-1"), null);
      assert.equal(await r.operation("op-1"), null);
      assert.deepEqual(await r.heads([]), new Map());
      assert.deepEqual(await r.existingRevisions([]), new Set());
      assert.deepEqual(await r.listRevisions(0, 1), []);
      assert.deepEqual(await r.listOperations(0, 1), []);
      assert.deepEqual(await r.listEvents(0, 1), []);
    });
  });

  it("appends round-trip, a transaction reads its own writes, and heads move", async (store) => {
    const first = await store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r1" }));
    const second = await store.transact(async (tx) => {
      const written = await writeOne(tx, { subjectId: "s", revisionId: "r2", previousRevisionId: "r1" });
      assert.deepEqual(await tx.counts(), { revisions: 2, subjects: 1, operations: 2, events: 2 });
      assert.equal((await tx.head("s")).revisionId, "r2");
      assert.deepEqual(await tx.revision("r2"), written.row);
      assert.deepEqual(await tx.operation("op-2"), written.entry);
      assert.deepEqual(await tx.existingRevisions(["r2", "nope", "r1"]), new Set(["r1", "r2"]));
      assert.deepEqual(await tx.listEvents(1, 5), [written.event]);
      return written;
    });
    await store.read(async (r) => {
      assert.deepEqual(await r.head("s"), { recordType: "artifact", subjectId: "s", revisionId: "r2", sequence: 2 });
      assert.deepEqual([...(await r.heads(["s", "absent", "s"])).keys()], ["s"]);
      assert.deepEqual(await r.revision("r1"), first.row);
      assert.deepEqual(await r.listRevisions(0, MAX_PAGE), [first.row, second.row]);
      assert.deepEqual(await r.listOperations(0, MAX_PAGE), [first.entry, second.entry]);
      assert.deepEqual(await r.listEvents(0, MAX_PAGE), [first.event, second.event]);
    });
  });

  it("one batch keeps sequences and history in order", async (store) => {
    const rows = [1, 2, 3].map((n) => revisionRow(n, { operationRef: "batch" }));
    const events = rows.map((row, i) => eventRow(i + 1, row));
    await store.transact(async (tx) => {
      await tx.appendRevisions(rows);
      await tx.appendEvents(events);
      await tx.appendOperation(ledgerRow(1, rows, 1));
    });
    const state = await snapshot(store);
    assert.deepEqual(state.revisions, rows);
    assert.deepEqual(state.events, events);
    assert.deepEqual(state.counts, { revisions: 3, subjects: 3, operations: 1, events: 3 });
  });

  it("a throw at any stage rolls everything back and rethrows", async (store) => {
    await store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r1" }));
    const before = await snapshot(store);
    const row = revisionRow(2, { subjectId: "s", revisionId: "r2", previousRevisionId: "r1" });
    const stages = [
      (tx) => tx.appendRevisions([row]),
      (tx) => tx.appendEvents([eventRow(2, row)]),
      (tx) => tx.appendOperation(ledgerRow(2, [row], 2)),
    ];
    for (let done = 0; done <= stages.length; done++) {
      const boom = new Error(`stop after ${done}`);
      await assert.rejects(store.transact(async (tx) => {
        for (const stage of stages.slice(0, done)) await stage(tx);
        throw boom;
      }), (error) => error === boom);
      assert.deepEqual(await snapshot(store), before);
      await store.read(async (r) => {
        assert.equal(await r.revision("r2"), null);
        assert.equal(await r.operation("op-2"), null);
      });
    }
    // The sequences and ids a rolled-back transaction used are free again.
    await store.transact(async (tx) => { for (const stage of stages) await stage(tx); });
    assert.equal((await snapshot(store)).counts.operations, 2);
  });

  it("structural violations are integrity errors that leave nothing behind", async (store) => {
    await store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r1" }));
    const before = await snapshot(store);
    // Each violation is built for the next free sequence number n.
    const bad = (n) => {
      const next = revisionRow(n);
      const event = eventRow(n, next);
      const entry = ledgerRow(n, [next], n);
      const unstored = { ...refOf(next), revisionId: "unstored" };
      return {
        "revision sequence gap": (tx) => tx.appendRevisions([revisionRow(n + 1)]),
        "revision sequence repeat": (tx) => tx.appendRevisions([revisionRow(n - 1, { revisionId: "other" })]),
        "batch out of order": (tx) => tx.appendRevisions([revisionRow(n + 1), next]),
        "revision overwritten": (tx) => tx.appendRevisions([revisionRow(n, { subjectId: "s", revisionId: "r1", extra: { note: "changed" } })]),
        "duplicate within a batch": (tx) => tx.appendRevisions([next, revisionRow(n + 1, { revisionId: next.revisionId })]),
        "wrong digest": (tx) => tx.appendRevisions([{ ...next, sha256: "0".repeat(64) }]),
        "record changed after digest": (tx) => tx.appendRevisions([{ ...next, record: { ...next.record, note: "x" } }]),
        "event sequence gap": (tx) => tx.appendEvents([{ ...event, sequence: n + 1 }]),
        "event for unstored revision": (tx) => tx.appendEvents([{ ...event, target: unstored }]),
        "ledger sequence gap": (tx) => tx.appendOperation({ ...entry, sequence: n + 1, revisions: [] }),
        "operation reference reused": (tx) => tx.appendOperation({ ...entry, operationRef: "op-1", revisions: [] }),
        "ledger row for unstored revision": (tx) => tx.appendOperation({ ...entry, revisions: [unstored] }),
      };
    };
    for (const title of Object.keys(bad(2))) {
      // Alone, then after valid appends so the rollback has something to undo.
      const attempt = (swallow) => store.transact(async (tx) => {
        await writeOne(tx, { subjectId: "pre", revisionId: "pre", operationRef: "pre" });
        const violation = bad(3)[title](tx);
        await (swallow ? violation.catch(() => {}) : violation);
      });
      await assert.rejects(store.transact(bad(2)[title]), failsWith("integrity"), title);
      await assert.rejects(attempt(false), failsWith("integrity"), `${title}, after appends`);
      await assert.rejects(attempt(true), failsWith("integrity"), `${title}, swallowed`);
      assert.deepEqual(await snapshot(store), before, title);
    }
  });

  it("concurrent transactions are serialized with no lost update", async (store) => {
    let active = 0;
    await Promise.all(Array.from({ length: 12 }, (_, i) => store.transact(async (tx) => {
      assert.equal(++active, 1);
      const counts = await tx.counts();
      await sleep(i % 3);
      const row = revisionRow(counts.revisions + 1, { subjectId: `s${i}`, revisionId: `r${i}`, operationRef: `op${i}` });
      await tx.appendRevisions([row]);
      await tx.appendEvents([eventRow(counts.events + 1, row)]);
      await tx.appendOperation(ledgerRow(counts.operations + 1, [row], counts.events + 1));
      active--;
    })));
    const state = await snapshot(store);
    const sequences = Array.from({ length: 12 }, (_, i) => i + 1);
    for (const table of ["revisions", "operations", "events"]) {
      assert.deepEqual(state[table].map((row) => row.sequence), sequences, table);
    }
  });

  it("of two writers expecting the same head, one wins; a failed writer does not block the queue", async (store) => {
    await store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r1" }));
    const stale = new Error("stale");
    const revise = (revisionId) => store.transact(async (tx) => {
      if ((await tx.head("s")).revisionId !== "r1") throw stale;
      await sleep(2);
      await writeOne(tx, { subjectId: "s", revisionId, previousRevisionId: "r1" });
    });
    const results = await Promise.allSettled([revise("a"), revise("b"), revise("c")]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected", "rejected"]);
    for (const result of results) if (result.status === "rejected") assert.equal(result.reason, stale);
    assert.equal((await snapshot(store)).counts.revisions, 2);
    await store.transact((tx) => writeOne(tx));
    assert.equal((await snapshot(store)).counts.revisions, 3);
  });

  it("a read keeps one snapshot while a writer commits or waits", async (store) => {
    await store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r1" }));
    let writing;
    await store.read(async (r) => {
      const before = await dump(r);
      writing = store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r2", previousRevisionId: "r1" }));
      await Promise.race([writing, sleep(100)]);
      assert.deepEqual(await dump(r), before);
      assert.equal(await r.revision("r2"), null);
      assert.equal(await r.operation("op-2"), null);
    });
    await writing;
    assert.equal((await snapshot(store)).counts.revisions, 2);
  });

  it("concurrent reads see whole operations only", async (store) => {
    const work = [];
    for (let i = 0; i < 8; i++) {
      work.push(store.transact(async (tx) => { await writeOne(tx); await sleep(1); }));
      work.push(store.read(async (r) => {
        const state = await dump(r);
        const n = state.revisions.length;
        assert.deepEqual(state.counts, { revisions: n, subjects: n, operations: n, events: n });
        assert.deepEqual([state.operations.length, state.events.length, state.heads.length], [n, n, n]);
      }));
    }
    await Promise.all(work);
  });

  it("stored rows are not aliased to what was passed in or handed out", async (store) => {
    const row = revisionRow(1, { subjectId: "s", revisionId: "r1", extra: { tags: ["a"] } });
    const event = eventRow(1, row);
    const entry = ledgerRow(1, [row], 1);
    const expected = structuredClone({ row, event, entry });
    await store.transact(async (tx) => {
      await tx.appendRevisions([row]);
      await tx.appendEvents([event]);
      await tx.appendOperation(entry);
      row.record.tags.push("after append");
      event.target.revisionId = "after append";
      entry.revisions.length = 0;
    });
    const check = () => store.read(async (r) => {
      assert.deepEqual(await r.revision("r1"), expected.row);
      assert.deepEqual(await r.listEvents(0, 1), [expected.event]);
      assert.deepEqual(await r.operation("op-1"), expected.entry);
      assert.equal((await r.head("s")).revisionId, "r1");
    });
    await check();
    await store.read(async (r) => {
      (await r.revision("r1")).record.tags.push("read");
      (await r.listRevisions(0, 1))[0].revisionId = "read";
      (await r.listEvents(0, 1))[0].target.revisionId = "read";
      (await r.operation("op-1")).revisions.length = 0;
      (await r.listOperations(0, 1))[0].operationRef = "read";
      const head = await r.head("s");
      if (!Object.isFrozen(head)) head.revisionId = "read";
      (await r.heads(["s"])).delete("s");
    });
    await check();
  });

  it("handles are unusable once their transaction or read has ended", async (store) => {
    const handles = [];
    await store.transact(async (tx) => { handles.push(tx); });
    await assert.rejects(store.transact(async (tx) => { handles.push(tx); throw new Error("no"); }), /no/);
    await store.read(async (r) => { handles.push(r); });
    await assert.rejects(store.read(async (r) => { handles.push(r); throw new Error("no"); }), /no/);
    for (const [index, handle] of handles.entries()) {
      for (const [method, ...args] of index < 2 ? [...READS, ...WRITES] : READS) {
        await assert.rejects(async () => handle[method](...args), failsWith("unavailable"), method);
      }
    }
    await assert.rejects(async () => handles[0].appendRevisions([revisionRow(1)]), failsWith("unavailable"));
    assert.deepEqual((await snapshot(store)).counts, EMPTY);
  });

  it("pages by sequence and rejects bounds outside 1..MAX_PAGE", async (store) => {
    await store.transact(async (tx) => { for (let i = 0; i < 5; i++) await writeOne(tx); });
    await store.read(async (r) => {
      for (const list of ["listRevisions", "listOperations", "listEvents"]) {
        const sequences = async (after, limit) => (await r[list](after, limit)).map((row) => row.sequence);
        assert.deepEqual(await sequences(0, 2), [1, 2]);
        assert.deepEqual(await sequences(2, 2), [3, 4]);
        assert.deepEqual(await sequences(4, 2), [5]);
        assert.deepEqual(await sequences(5, 2), []);
        assert.deepEqual(await sequences(99, MAX_PAGE), []);
      }
    });
    for (const [after, limit] of [[0, 0], [0, MAX_PAGE + 1], [-1, 1], [0.5, 1], [0, 1.5]]) {
      await assert.rejects(store.read((r) => r.listEvents(after, limit)), failsWith("invalid-request"), `${after},${limit}`);
    }
  });

  const OPAQUE = ["__proto__", "constructor", "a\u0000b", "a", "\u{1F600} é é \u2028", "x".repeat(10_000)];
  const writeOpaque = (store) => store.transact(async (tx) => {
    for (const subjectId of OPAQUE) await writeOne(tx, { subjectId });
  });
  const checkOpaque = (store) => store.read(async (r) => {
    const heads = await r.heads(OPAQUE);
    assert.equal(heads.size, OPAQUE.length);
    for (const [i, subjectId] of OPAQUE.entries()) {
      assert.equal((await r.head(subjectId)).subjectId, subjectId);
      assert.equal(heads.get(subjectId).revisionId, `revision-${i + 1}`);
      assert.equal((await r.revision(`revision-${i + 1}`)).record.artifactId, subjectId);
    }
    assert.equal(await r.head("toString"), null);
  });

  it("subject ids are opaque text", async (store) => {
    await writeOpaque(store);
    await checkOpaque(store);
  });

  it("close is idempotent and ends all access", async (store) => {
    const pending = store.transact(async (tx) => { await writeOne(tx); });
    const closing = store.close();
    await Promise.allSettled([pending, closing]);
    await store.close();
    await assert.rejects(store.read(async () => {}), failsWith("unavailable"));
    await assert.rejects(store.transact(async () => {}), failsWith("unavailable"));
  });

  if (reopen) {
    it("committed rows survive a restart and rolled-back ones stay absent", async (store, restart) => {
      await writeOpaque(store);
      await assert.rejects(store.transact(async (tx) => {
        await writeOne(tx, { subjectId: "lost", revisionId: "lost", operationRef: "lost" });
        throw new Error("crash");
      }), /crash/);
      const before = await snapshot(store);
      const next = await restart();
      assert.deepEqual(await snapshot(next), before);
      await checkOpaque(next);
      await next.read(async (r) => {
        assert.equal(await r.revision("lost"), null);
        assert.equal(await r.operation("lost"), null);
        assert.equal(await r.head("lost"), null);
      });
      // The replay ledger and the uniqueness rules still hold.
      await assert.rejects(next.transact((tx) => writeOne(tx, { operationRef: "op-1", revisionId: "fresh" })),
        failsWith("integrity"));
      await assert.rejects(next.transact((tx) => writeOne(tx, { revisionId: "revision-1" })), failsWith("integrity"));
      await next.transact((tx) => writeOne(tx));
      assert.equal((await snapshot(next)).counts.revisions, before.counts.revisions + 1);
    });
  }
}
