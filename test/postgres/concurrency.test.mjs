import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { canonicalDigest, canonicalize, createAuthorizer, createOperations } from "../../dist/persistence/index.js";
import { inTransaction } from "../../dist/persistence/postgres/sql.js";
import { dump, eventRow, ledgerRow, revisionRow, writeOne } from "../support/persistence/conformance.mjs";
import { bounded, sandbox, waitForWriterLock } from "../support/persistence/real-postgres.mjs";

const options = { timeout: 60_000 };
const artifact = JSON.parse(await readFile(new URL("../../fixtures/canonical/artifact/valid/minimal.json", import.meta.url)));
const actor = { id: "pg-suite-editor" };
const grant = { id: "pg-suite-grant", actorId: actor.id, recordTypes: ["artifact"],
  actions: ["records.create", "records.revise"] };
const authorizer = createAuthorizer([grant]);
const clock = () => "2026-12-24T00:00:00.000Z";
const operations = store => createOperations({ store, authorizer, clock, timeoutMs: 20_000 });
const write = (api, request) => api.write(actor, grant, request);
const seedRequest = { operationRef: "seed", type: "records.create", records: [artifact],
  expectedHeads: { [artifact.artifactId]: null } };
function branch(n) {
  return { operationRef: `branch-${n}`, type: "records.revise",
    records: [{ ...artifact, revisionId: artifact.revisionId.slice(0, -1) + n,
      previousRevisionId: artifact.revisionId }],
    expectedHeads: { [artifact.artifactId]: artifact.revisionId } };
}

// This wrapper only delays the commit boundary; it does not change SQL, lock
// behavior, results or errors. Use a separate driver/pool for every participant.
function holdCommit(store, staged, release) {
  return { ...store, transact: fn => store.transact(async tx => {
    const result = await fn(tx);
    staged.release();
    await release.wait();
    return result;
  }) };
}

test("real PostgreSQL: two connections racing on one head publish one revision and one history event", options, async t => {
  const f = await sandbox(t);
  const first = await f.store();
  const second = await f.store(false);
  const observer = f.client();
  assert.equal((await write(operations(first), seedRequest)).status, "succeeded");
  const before = await first.read(dump);
  const staged = f.gate("first revision staged"), release = f.gate("release first writer");
  const requestA = branch(4), requestB = branch(5);
  const a = f.track(write(operations(holdCommit(first, staged, release)), requestA));
  await staged.wait();
  const b = f.track(write(operations(second), requestB));
  await waitForWriterLock(observer, f.schema);
  release.release();
  const [winner, loser] = await bounded(Promise.all([a, b]), "both writer results");
  assert.equal(winner.status, "succeeded");
  assert.equal(loser.status, "conflict");
  assert.equal(loser.error.code, "stale-revision");
  const after = await second.read(dump);
  assert.deepEqual(after.counts, { subjects: 1, revisions: 2, operations: 2, events: 2 });
  assert.deepEqual(after.revisions.map(r => r.record), [artifact, requestA.records[0]]);
  assert.deepEqual(after.heads.map(h => h.revisionId), [requestA.records[0].revisionId]);
  assert.deepEqual(after.operations.map(o => o.operationRef), ["seed", requestA.operationRef]);
  assert.deepEqual(after.events, [...before.events, {
    sequence: 2, operationRef: requestA.operationRef, actorId: actor.id, capabilityId: grant.id,
    type: "record.revised", target: winner.receipt.revisions[0], at: clock(), outcome: "succeeded", evidenceRef: null,
  }]);
  assert.deepEqual(await operations(second).status(requestB.operationRef), { status: "unknown" });
  assert.equal(await second.read(r => r.revision(requestB.records[0].revisionId)), null);
  // Replays through another pool do not append another event or ledger row.
  assert.equal((await write(operations(second), requestA)).replayed, true);
  assert.deepEqual(await first.read(dump), after);
});

test("real PostgreSQL: a reader completes beside an open writer and retains its snapshot across commit", options, async t => {
  const f = await sandbox(t);
  const writer = await f.store(), reader = await f.store(false);
  await writer.transact(tx => writeOne(tx, { subjectId: "s", revisionId: "r1" }));
  const before = await reader.read(dump);
  const staged = f.gate("uncommitted rows staged"), release = f.gate("reader permits commit");
  const writing = f.track(writer.transact(async tx => {
    await writeOne(tx, { subjectId: "s", revisionId: "r2", previousRevisionId: "r1" });
    staged.release();
    await release.wait();
  }));
  await staged.wait();
  const reading = f.track(reader.read(async r => {
    // Must complete while writer is still held, seeing no uncommitted rows.
    assert.deepEqual(await bounded(dump(r), "reader alongside open writer"), before);
    assert.equal(await r.revision("r2"), null);
    assert.equal(await r.operation("op-2"), null);
    release.release();
    await bounded(writing, "writer commits during reader snapshot");
    assert.deepEqual(await dump(r), before);
  }));
  await bounded(reading, "snapshot reader finishes");
  const after = await reader.read(dump);
  assert.deepEqual(after.counts, { subjects: 1, revisions: 2, operations: 2, events: 2 });
  assert.equal(after.heads[0].revisionId, "r2");
  assert.deepEqual(after.events.map(e => [e.sequence, e.target.revisionId]), [[1, "r1"], [2, "r2"]]);
  assert.deepEqual(after.operations.map(o => o.operationRef), ["op-1", "op-2"]);
});

test("real PostgreSQL: a server-observed lock waiter proceeds after the holder rolls back", options, async t => {
  const f = await sandbox(t);
  const holder = await f.store(), waiter = await f.store(false), observer = f.client();
  const staged = f.gate("holder staged rows"), release = f.gate("roll back lock holder");
  const rollback = new Error("intentional callback rollback");
  const holding = f.track(holder.transact(async tx => {
    await writeOne(tx, { subjectId: "discarded", revisionId: "discarded", operationRef: "discarded" });
    staged.release();
    await release.wait();
    throw rollback;
  }));
  await staged.wait();
  let entered = false;
  const waiting = f.track(waiter.transact(async tx => {
    entered = true;
    assert.deepEqual(await tx.counts(), { subjects: 0, revisions: 0, operations: 0, events: 0 });
    return writeOne(tx, { subjectId: "kept", revisionId: "kept", operationRef: "kept" });
  }));
  await waitForWriterLock(observer, f.schema);
  assert.equal(entered, false, "waiting transaction callback must not start before acquiring the lock");
  release.release();
  await assert.rejects(holding, error => error === rollback);
  const kept = await bounded(waiting, "waiter acquires released lock");
  const state = await waiter.read(dump);
  assert.deepEqual(state.counts, { subjects: 1, revisions: 1, operations: 1, events: 1 });
  assert.deepEqual(state.revisions, [kept.row]);
  assert.deepEqual(state.events, [kept.event]);
  assert.deepEqual(state.operations, [kept.entry]);
  assert.deepEqual(state.heads.map(h => h.revisionId), ["kept"]);
  assert.equal(await waiter.read(r => r.operation("discarded")), null);
});

// Populate the actual adapter tables through the retry runner's Session, so a
// server abort must roll back a whole revision + head + ledger + history event.
// The row encodings are the existing conformance fixture encodings. This tests
// the production inTransaction retry loop without changing writer isolation or
// fabricating driver errors. Ordinary store writers remain READ COMMITTED.
async function appendRetryFixture(session, row, event, entry) {
  await session.query(`INSERT INTO tessera_revisions
    (sequence, revision_id, subject_key, record_type, previous_revision_id, operation_ref, sha256, canonical, index_version)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,2)`, [row.sequence, row.revisionId, canonicalDigest(row.subjectId),
    row.recordType, row.previousRevisionId, row.operationRef, row.sha256, canonicalize(row.record)]);
  await session.query(`UPDATE tessera_heads SET revision_id=$1, sequence=$2 WHERE subject_key=$3`,
    [row.revisionId, row.sequence, canonicalDigest(row.subjectId)]);
  const { sequence, ...receipt } = entry;
  await session.query("INSERT INTO tessera_operations (sequence, operation_ref, canonical) VALUES ($1,$2,$3)",
    [sequence, entry.operationRef, canonicalize(receipt)]);
  await session.query("INSERT INTO tessera_events (sequence, operation_ref, canonical) VALUES ($1,$2,$3)",
    [event.sequence, event.operationRef, canonicalize(event)]);
}

test("real PostgreSQL: server SQLSTATE 40001 rolls back all effects and the production retry loop succeeds", options, async t => {
  const f = await sandbox(t);
  const store = await f.store();
  const initial = await store.transact(tx => writeOne(tx, { subjectId: "s", revisionId: "r1" }));
  const client = f.client(), competitor = f.client();
  await client.query("CREATE TABLE retry_probe (id integer PRIMARY KEY, value integer NOT NULL)");
  await client.query("INSERT INTO retry_probe VALUES (1, 0)");
  const row = revisionRow(2, { subjectId: "s", revisionId: "r2", previousRevisionId: "r1" });
  const event = eventRow(2, row), entry = ledgerRow(2, [row], 2);
  const snapshotted = f.gate("serializable snapshot established"), updated = f.gate("competitor committed");
  const sqlstates = [], transactionIds = [];
  // Observe and rethrow the original server error unchanged, before Session
  // translates it. No injected SQLSTATE, fake client, or time-based race.
  const observed = {
    transaction: fn => client.transaction(tx => fn({
      async query(sql, params) {
        try { return await tx.query(sql, params); }
        catch (error) { sqlstates.push(error.code); throw error; }
      },
    })),
  };
  let attempts = 0;
  // This drives inTransaction directly, not store.transact: a store writer runs
  // READ COMMITTED behind an exclusive lock, where PostgreSQL never raises 40001.
  // store.transact's own retry and abort paths are covered offline in
  // test/persistence-postgres.test.mjs with injected SQLSTATEs.
  const retrying = f.track(inTransaction(observed, [
    "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE",
    "LOCK TABLE tessera_lock IN EXCLUSIVE MODE",
  ], 1, async session => {
    attempts++;
    const [snapshot] = await session.query("SELECT value, txid_current()::text AS transaction_id FROM retry_probe WHERE id=1");
    transactionIds.push(snapshot.transaction_id);
    assert.equal(snapshot.value, attempts - 1);
    await appendRetryFixture(session, row, event, entry);
    if (attempts === 1) {
      snapshotted.release();
      await updated.wait();
    }
    // First attempt updates a row changed since its SERIALIZABLE snapshot:
    // PostgreSQL itself raises 40001. The second reads the new snapshot.
    const [result] = await session.query("UPDATE retry_probe SET value=value+1 WHERE id=1 RETURNING value");
    return result.value;
  }));
  await snapshotted.wait();
  await competitor.transaction(async tx => {
    const { rows } = await tx.query("UPDATE retry_probe SET value=value+1 WHERE id=1 RETURNING value");
    assert.equal(rows[0].value, 1);
  });
  updated.release();
  assert.equal(await bounded(retrying, "server serialization retry succeeds"), 2);
  assert.equal(attempts, 2);
  assert.deepEqual(sqlstates, ["40001"]);
  assert.equal(new Set(transactionIds).size, 2, "retry must start a new database transaction");
  assert.deepEqual((await client.query("SELECT value FROM retry_probe WHERE id=1")).rows, [{ value: 2 }]);
  const state = await store.read(dump);
  assert.deepEqual(state.counts, { subjects: 1, revisions: 2, operations: 2, events: 2 });
  assert.deepEqual(state.revisions, [initial.row, row]);
  assert.deepEqual(state.events, [initial.event, event]);
  assert.deepEqual(state.operations, [initial.entry, entry]);
  assert.deepEqual(state.heads, [{ recordType: "artifact", subjectId: "s", revisionId: "r2", sequence: 2 }]);
});
