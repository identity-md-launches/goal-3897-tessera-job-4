import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { canonicalize } from "../dist/persistence/jcs.js";
import { MIGRATIONS, openPostgresStore } from "../dist/persistence/postgres/index.js";
import { migrateSchema } from "../dist/persistence/postgres/migrations.js";
import { dump, eventRow, ledgerRow, revisionRow, storeConformance, writeOne } from "./support/persistence/conformance.mjs";
import { openPglite } from "./support/persistence/pglite.mjs";

const EMPTY = { revisions: 0, subjects: 0, operations: 0, events: 0 };
const failsWith = (code, message = /./) => (error) => {
  assert.equal(error?.name, "PersistenceError");
  assert.equal(error.code, code);
  assert.match(error.message, message);
  return true;
};
const sqlError = (code, text = "driver text") => Object.assign(new Error(text), { code });

const dirs = [];
after(async () => { for (const dir of dirs) await rm(dir, { recursive: true, force: true }); });
async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), "tessera-postgres-"));
  dirs.push(dir);
  return dir;
}

/** An empty in-memory database, closed when the test ends. */
async function database(t) {
  const client = await openPglite();
  t.after(() => client.close());
  return client;
}

/** The client with before(sql, params) run ahead of each statement and commit() ahead of each COMMIT. */
const intercept = (client, { before = () => {}, commit = () => {}, rows = (r) => r }) => {
  const on = (target) => ({
    query: async (sql, params) => {
      await before(sql, params);
      const result = await target.query(sql, params);
      return { ...result, rows: rows(result.rows) };
    },
  });
  return {
    ...on(client),
    transaction: (fn) => client.transaction(async (tx) => {
      const result = await fn(on(tx));
      await commit();
      return result;
    }),
  };
};

// ---------------------------------------------------------------------------
// Conformance
// ---------------------------------------------------------------------------

storeConformance(test, {
  name: "postgres store in memory",
  open: async () => openPostgresStore({ client: await openPglite(), ownsClient: true }),
});

const directories = new WeakMap();
async function openDirectory(dir) {
  const store = await openPostgresStore({ client: await openPglite(dir), ownsClient: true });
  directories.set(store, dir);
  return store;
}
storeConformance(test, {
  name: "postgres store in a directory",
  open: async () => openDirectory(await tempDir()),
  reopen: async (store) => { await store.close(); return openDirectory(directories.get(store)); },
});

// ---------------------------------------------------------------------------
// Migrations
// ---------------------------------------------------------------------------

const recorded = async (client) =>
  (await client.query("SELECT version, name, sha256 FROM tessera_schema_migrations ORDER BY version")).rows;
const tables = async (client) => (await client.query(
  "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name")).rows.map((r) => r.table_name);
const V1_TABLES = ["tessera_events", "tessera_heads", "tessera_lock", "tessera_operations", "tessera_revisions", "tessera_schema_migrations"];
const ALL_TABLES = [...V1_TABLES, "tessera_discovery", "tessera_links", "tessera_names"].sort();

test("postgres migrations: opening again changes nothing, and the schema holds tables only", async (t) => {
  const client = await database(t);
  assert.deepEqual(MIGRATIONS.map((m) => m.version), MIGRATIONS.map((_, i) => i + 1));
  const store = await openPostgresStore({ client });
  assert.equal(store.kind, "postgres");
  await store.transact((tx) => writeOne(tx));
  const [state, history] = [await store.read(dump), await recorded(client)];
  assert.equal(history.length, MIGRATIONS.length);
  for (const migrate of [true, false]) {
    const again = await openPostgresStore({ client, migrate });
    assert.deepEqual(await again.read(dump), state);
    assert.deepEqual(await recorded(client), history);
  }
  assert.deepEqual(await tables(client), ALL_TABLES);
  for (const query of [
    "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal",
    "SELECT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace",
    "SELECT relname FROM pg_class WHERE relkind IN ('S', 'v', 'm') AND relnamespace = 'public'::regnamespace",
    "SELECT rulename FROM pg_rules WHERE schemaname = 'public'",
  ]) assert.deepEqual((await client.query(query)).rows, [], query);
});

test("postgres migrations: with migrate false a pending migration is refused and nothing is created", async (t) => {
  const client = await database(t);
  await assert.rejects(openPostgresStore({ client, migrate: false }), failsWith("integrity", /not been applied/));
  assert.deepEqual(await tables(client), []);
});

test("postgres migrations: a changed, newer or missing recorded migration is refused", async (t) => {
  const client = await database(t);
  await openPostgresStore({ client });
  const [first] = await recorded(client);
  const refused = async (message) => {
    for (const migrate of [true, false]) await assert.rejects(openPostgresStore({ client, migrate }), failsWith("integrity", message));
  };
  await client.query("UPDATE tessera_schema_migrations SET sha256 = $1 WHERE version = 1", ["0".repeat(64)]);
  await refused(/differs/);
  await client.query("UPDATE tessera_schema_migrations SET sha256 = $1 WHERE version = 1", [first.sha256]);
  await client.query("INSERT INTO tessera_schema_migrations VALUES ($1, 'future', $2)", [MIGRATIONS.length + 1, first.sha256]);
  await refused(/newer/);
  await client.query("DELETE FROM tessera_schema_migrations WHERE version = 1");
  await refused(/not contiguous/);
});

test("postgres migrations: a failed migration leaves the last complete version, and a corrected one resumes", async (t) => {
  const client = await database(t);
  const second = (sql) => [MIGRATIONS[0], { version: 2, name: "second", sql }];
  await assert.rejects(
    migrateSchema(client, second("CREATE TABLE tessera_extra (id integer);\nCREATE TABLE tessera_heads (id integer);\n"), true, 3),
    failsWith("integrity"));
  assert.deepEqual(await tables(client), V1_TABLES);
  assert.equal((await recorded(client)).length, 1);
  await migrateSchema(client, second("CREATE TABLE tessera_extra (id integer);\n"), true, 3);
  assert.deepEqual((await recorded(client)).map((row) => row.version), [1, 2]);
  assert.ok((await tables(client)).includes("tessera_extra"));
});

test("postgres migrations: a deadlock or lost connection part way is rolled back whole; the first is retried", async (t) => {
  const client = await database(t);
  let failures = 0;
  const failing = (code, times) => {
    failures = 0;
    return intercept(client, { before: (sql) => {
      if (sql.includes("CREATE TABLE tessera_events") && failures < times) { failures++; throw sqlError(code); }
    } });
  };
  await assert.rejects(openPostgresStore({ client: failing("08006", 1) }), failsWith("unavailable"));
  assert.equal(failures, 1);
  assert.deepEqual(await tables(client), []);
  await assert.rejects(openPostgresStore({ client: failing("40P01", 9), serializationRetries: 2 }), failsWith("unavailable", /serialize/));
  assert.equal(failures, 3);
  assert.deepEqual(await tables(client), []);
  await openPostgresStore({ client: failing("40P01", 2), serializationRetries: 2 });
  assert.equal(failures, 2);
  assert.deepEqual(await tables(client), ALL_TABLES);
});

test("postgres migrations: stores opened at once migrate once", async (t) => {
  const client = await database(t);
  await Promise.all([1, 2, 3].map(() => openPostgresStore({ client })));
  assert.equal((await recorded(client)).length, MIGRATIONS.length);
  assert.equal((await client.query("SELECT id FROM tessera_lock")).rows.length, 1);
});

// ---------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------

test("postgres store: a writer locks before it reads, a reader takes one snapshot, and values are only parameters", async (t) => {
  const log = [];
  const client = intercept(await database(t), { before: (sql, params) => { log.push({ sql, params }); } });
  const store = await openPostgresStore({ client });
  log.length = 0;
  const nasty = "x'); DROP TABLE tessera_heads; --";
  const options = { subjectId: nasty, revisionId: `r-${nasty}`, operationRef: `o-${nasty}` };
  await store.transact((tx) => writeOne(tx, options));
  assert.deepEqual(log.slice(0, 2).map((entry) => entry.sql), [
    "SET TRANSACTION ISOLATION LEVEL READ COMMITTED", "LOCK TABLE tessera_lock IN EXCLUSIVE MODE"]);
  const writes = log.splice(0);
  await store.read(async (r) => {
    assert.equal((await r.head(nasty)).revisionId, options.revisionId);
    assert.equal((await r.revision(options.revisionId)).subjectId, nasty);
    assert.equal((await r.operation(options.operationRef)).sequence, 1);
    assert.deepEqual(await r.existingRevisions([options.revisionId, nasty]), new Set([options.revisionId]));
  });
  assert.equal(log[0].sql, "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
  for (const { sql } of [...writes, ...log]) assert.ok(!sql.includes("DROP"), sql);
  // The snapshot is read-only in the database too.
  await assert.rejects(client.transaction(async (tx) => {
    await tx.query(log[0].sql);
    await tx.query("DELETE FROM tessera_events");
  }), { code: "25006" });
});

test("postgres store: two stores on one database write concurrently without a gap or a lost update", async (t) => {
  const client = await database(t);
  const stores = [await openPostgresStore({ client }), await openPostgresStore({ client })];
  await stores[0].transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r0", operationRef: "o0" }));
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => stores[i % 2].transact(async (tx) => {
    // Odd writers contend for one head, even ones create a subject each.
    const contended = i % 4 < 2;
    if (contended && (await tx.head("s")).revisionId !== "r0") throw new Error("stale");
    await writeOne(tx, { subjectId: contended ? "s" : `s${i}`, revisionId: `r${i + 1}`, operationRef: `o${i + 1}`,
      previousRevisionId: contended ? "r0" : null });
  })));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 5);
  for (const store of stores) {
    const state = await store.read(dump);
    assert.deepEqual(state.counts, { revisions: 6, subjects: 5, operations: 6, events: 6 });
    for (const name of ["revisions", "operations", "events"]) {
      assert.deepEqual(state[name].map((row) => row.sequence), [1, 2, 3, 4, 5, 6], name);
    }
  }
});

test("postgres store: calls made together, or not awaited, still commit in order or fail the transaction", async (t) => {
  const store = await openPostgresStore({ client: await database(t) });
  const rows = [1, 2, 3].map((n) => revisionRow(n, { operationRef: "o" }));
  await store.transact(async (tx) => {
    await Promise.all(rows.map((row) => tx.appendRevisions([row])));
    void tx.appendEvents(rows.map((row, i) => eventRow(i + 1, row)));
    void tx.appendOperation(ledgerRow(1, rows, 1));
  });
  const state = await store.read(dump);
  assert.deepEqual(state.counts, { revisions: 3, subjects: 3, operations: 1, events: 3 });
  await assert.rejects(store.transact(async (tx) => {
    await writeOne(tx);
    tx.appendRevisions([revisionRow(9)]).catch(() => {});
  }), failsWith("integrity"));
  assert.deepEqual(await store.read(dump), state);
});

test("postgres store: a serialization failure is retried from the start, also at COMMIT, then unavailable", async (t) => {
  const client = await database(t);
  await openPostgresStore({ client });
  for (const at of ["statement", "commit"]) {
    for (const code of ["40001", "40P01"]) {
      let [left, runs] = [0, 0];
      const fail = () => { if (left > 0) { left--; throw sqlError(code); } };
      const store = await openPostgresStore({ client: intercept(client, {
        before: (sql) => { if (at === "statement" && sql.includes("INTO tessera_operations")) fail(); },
        commit: () => { if (at === "commit") fail(); },
      }), serializationRetries: 2 });
      const before = await store.read(dump);
      const write = () => store.transact(async (tx) => { runs++; return writeOne(tx); });
      left = 3;
      await assert.rejects(write(), (error) => {
        assert.deepEqual(error.details, { sqlstate: code });
        return failsWith("unavailable", /serialize/)(error);
      });
      assert.equal(runs, 3);
      assert.deepEqual(await store.read(dump), before);
      left = 2;
      const { row } = await write();
      assert.equal(runs, 6);
      assert.equal(row.sequence, before.counts.revisions + 1);
      assert.equal((await store.read(dump)).counts.operations, before.counts.operations + 1);
    }
  }
  for (const serializationRetries of [-1, 1.5, "3"]) {
    await assert.rejects(openPostgresStore({ client, serializationRetries }), RangeError);
  }
});

test("postgres store: a distinct callback throw overrides a retryable statement failure", async (t) => {
  const client = await database(t);
  for (const code of ["40P01", "40001"]) {
    for (const serializationRetries of [1, 0]) {
      let fail = false, runs = 0;
      const store = await openPostgresStore({ client: intercept(client, { before: (sql) => {
        if (fail && sql.includes("INTO tessera_operations")) {
          fail = false;
          throw sqlError(code);
        }
      } }), serializationRetries });
      const before = await store.read(dump);
      for (const veto of [new Error("veto"), undefined]) {
        fail = true;
        runs = 0;
        await assert.rejects(store.transact(async (tx) => {
          runs++;
          try {
            await writeOne(tx);
          } catch (error) {
            assert.deepEqual(error.details, { sqlstate: code });
            throw veto;
          }
        }), (error) => error === veto);
        assert.equal(runs, 1);
        assert.deepEqual(await store.read(dump), before);
      }
    }
  }
});

test("postgres store: rethrowing or swallowing a retryable failure still requires a successful transaction", async (t) => {
  const client = await database(t);
  for (const swallow of [false, true]) {
    for (const serializationRetries of [1, 0]) {
      let runs = 0;
      const store = await openPostgresStore({ client: intercept(client, { before: (sql) => {
        if (runs === 1 && sql.includes("INTO tessera_operations")) throw sqlError("40P01");
      } }), serializationRetries });
      const before = await store.read(dump);
      const work = store.transact(async (tx) => {
        runs++;
        try {
          await writeOne(tx);
        } catch (error) {
          if (!swallow) throw error;
          return "ignored";
        }
        return "ok";
      });
      if (serializationRetries) {
        assert.equal(await work, "ok");
        assert.equal((await store.read(dump)).counts.operations, before.counts.operations + 1);
      } else {
        await assert.rejects(work, failsWith("unavailable", /serialize/));
        assert.deepEqual(await store.read(dump), before);
      }
      assert.equal(runs, serializationRetries + 1);
    }
  }
});

test("postgres store: a backend failure is unavailable, is not retried, and carries no record content", async (t) => {
  const client = await database(t);
  let code = null;
  let runs = 0;
  const store = await openPostgresStore({ client: intercept(client, { before: (sql) => {
    if (code !== null && sql.includes("INTO tessera_events")) throw sqlError(code, "secret content");
  } }) });
  for (code of ["08006", "57P01", "53300", "ECONNRESET", undefined, 7]) {
    // Swallowing the failure must not turn PostgreSQL's silent ROLLBACK into a success.
    for (const swallow of [false, true]) {
      runs = 0;
      await assert.rejects(store.transact(async (tx) => {
        runs++;
        await (swallow ? writeOne(tx).catch(() => {}) : writeOne(tx));
      }), (error) => {
        assert.ok(!`${error.stack} ${JSON.stringify(error.toInfo())} ${error.cause}`.includes("secret"));
        return failsWith("unavailable")(error);
      });
      assert.equal(runs, 1);
    }
  }
  code = null;
  assert.deepEqual((await store.read(dump)).counts, EMPTY);
  await store.transact((tx) => writeOne(tx));
});

test("postgres store: a connection lost at COMMIT reports an unknown outcome and is not run again", async (t) => {
  const client = await database(t);
  let lose = false;
  const store = await openPostgresStore({ client: {
    query: client.query,
    // The commit reaches the database; its confirmation does not come back.
    transaction: async (fn) => {
      const result = await client.transaction(fn);
      if (lose) throw sqlError("08006");
      return result;
    },
  } });
  lose = true;
  await assert.rejects(store.transact((tx) => writeOne(tx)), failsWith("unavailable", /outcome is unknown/));
  lose = false;
  assert.deepEqual(await store.read((r) => r.counts()), { revisions: 1, subjects: 1, operations: 1, events: 1 });
});

test("postgres store: close waits for work that started, and closes only a client it owns", async (t) => {
  const client = await database(t);
  let closed = 0;
  const counted = { ...client, close: async () => { closed++; } };
  for (const ownsClient of [false, true]) {
    const store = await openPostgresStore({ client: counted, ownsClient });
    let committed = false;
    const pending = store.transact((tx) => writeOne(tx)).then(() => { committed = true; });
    await Promise.all([store.close(), store.close()]);
    assert.equal(committed, true);
    await pending;
    assert.equal(closed, ownsClient ? 1 : 0);
  }
});

// ---------------------------------------------------------------------------
// Stored form
// ---------------------------------------------------------------------------

const EDGES = { "\u20ac": "\u0000\u001f\u2028\u{1F602}\"\\", "\u{1F602}": 1, "\ufb33": [1e21, 1e-7, 5e-324, 0.1, -1.5, 9007199254740991],
  "": {}, a: { z: null, y: [true, []] }, NULL: "NULL", "\r": "{\"not\":\"nested\"}" };

test("postgres store: records, receipts and events are stored as RFC 8785 text and read back exactly", async (t) => {
  const client = await database(t);
  const store = await openPostgresStore({ client });
  const { row, event, entry } = await store.transact((tx) => writeOne(tx, { subjectId: "a\u0000b", extra: { edges: EDGES } }));
  const text = async (table) => (await client.query(`SELECT canonical FROM ${table}`)).rows[0].canonical;
  assert.equal(await text("tessera_revisions"), canonicalize(row.record));
  assert.equal(await text("tessera_events"), canonicalize(event));
  const { sequence, ...receipt } = entry;
  assert.equal(await text("tessera_operations"), canonicalize(receipt));
  assert.deepEqual(await store.read(dump), {
    counts: { revisions: 1, subjects: 1, operations: 1, events: 1 }, revisions: [row], operations: [entry], events: [event],
    heads: [{ recordType: "artifact", subjectId: "a\u0000b", revisionId: row.revisionId, sequence }],
  });
});

test("postgres store: bigint columns may arrive as strings, as node-postgres returns them", async (t) => {
  const client = intercept(await database(t), { rows: (rows) => rows.map((row) => Object.fromEntries(
    Object.entries(row).map(([name, value]) => [name, typeof value === "number" || typeof value === "bigint" ? String(value) : value]))) });
  const store = await openPostgresStore({ client });
  const { row, event, entry } = await store.transact((tx) => writeOne(tx));
  const state = await store.read(dump);
  assert.deepEqual([state.revisions, state.events, state.operations], [[row], [event], [entry]]);
  assert.deepEqual(state.counts, { revisions: 1, subjects: 1, operations: 1, events: 1 });
  assert.equal(state.heads[0].sequence, 1);
  await openPostgresStore({ client });
});

test("postgres store: rows it could not give back exactly are integrity errors and leave nothing", async (t) => {
  const store = await openPostgresStore({ client: await database(t) });
  const row = revisionRow(1);
  const cyclic = {};
  cyclic.self = cyclic;
  const bad = [null, 1, [], { ...row, subjectId: "other" }, { ...row, recordType: "source" }, { ...row, recordType: "toString" },
    { ...row, extra: 1 }, { ...row, record: null }, { ...row, record: undefined }, revisionRow(1, { revisionId: "a\u0000b" }),
    revisionRow(1, { operationRef: "a\u0000b" }), revisionRow(1, { previousRevisionId: "a\u0000b" }),
    ...[undefined, NaN, 1n, new Date(0), "\ud800", cyclic].map((value) => ({ ...row, record: { ...row.record, value } }))];
  for (const [index, value] of bad.entries()) {
    await assert.rejects(store.transact((tx) => tx.appendRevisions([value])), failsWith("integrity"), `row ${index}`);
  }
  await assert.rejects(store.transact((tx) => tx.appendEvents([null])), failsWith("integrity"));
  await assert.rejects(store.transact((tx) => tx.appendOperation(null)), failsWith("integrity"));
  assert.deepEqual((await store.read(dump)).counts, EMPTY);
  // As lookups the same strings simply match nothing and do not fail the transaction.
  await store.transact(async (tx) => {
    for (const id of ["a\u0000b", "\ud800"]) {
      assert.equal(await tx.revision(id), null);
      assert.equal(await tx.operation(id), null);
      assert.equal(await tx.head(id), null);
      assert.deepEqual(await tx.existingRevisions([id]), new Set());
    }
    await writeOne(tx);
  });
});

test("postgres store: a record altered in the database is reported, not returned", async (t) => {
  const client = await database(t);
  const store = await openPostgresStore({ client });
  await store.transact((tx) => writeOne(tx, { extra: { note: "before" } }));
  await client.query("UPDATE tessera_revisions SET canonical = replace(canonical, 'before', 'behind')");
  await assert.rejects(store.read((r) => r.revision("revision-1")), failsWith("integrity", /digest/));
  await assert.rejects(store.read((r) => r.listRevisions(0, 1)), failsWith("integrity", /digest/));
});

test("postgres store: one append larger than a statement part keeps order and the last head", async (t) => {
  const store = await openPostgresStore({ client: await database(t) });
  // More rows than one part, one subject in every part, and enough bytes to split by size.
  const rows = Array.from({ length: 2_500 }, (_, i) => revisionRow(i + 1, {
    operationRef: "import", subjectId: i % 500 === 0 ? "often" : `s${i}`, extra: { pad: "p".repeat(i % 500 === 0 ? 1_500_000 : 10) } }));
  const events = rows.map((row, i) => eventRow(i + 1, row));
  await store.transact(async (tx) => {
    await tx.appendRevisions(rows);
    await tx.appendEvents(events);
    await tx.appendOperation(ledgerRow(1, rows, 1));
  });
  const state = await store.read(dump);
  assert.deepEqual(state.counts, { revisions: 2_500, subjects: 2_496, operations: 1, events: 2_500 });
  assert.deepEqual(state.revisions, rows);
  assert.deepEqual(state.events, events);
  assert.equal(state.heads.find((head) => head.subjectId === "often").sequence, 2_001);
});

// ---------------------------------------------------------------------------
// Durability
// ---------------------------------------------------------------------------

test("postgres store: records, operations and events are the same after the directory is reopened", async () => {
  const dir = await tempDir();
  let store = await openDirectory(dir);
  const first = await store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r1", extra: { edges: EDGES } }));
  const second = await store.transact((tx) => writeOne(tx, { subjectId: "s", revisionId: "r2", previousRevisionId: "r1" }));
  const before = await store.read(dump);
  const history = (reader) => reader.discover({ kind: "history", id: "s" });
  const indexed = await store.read(history);
  assert.deepEqual(indexed.items, before.revisions);
  await store.close();
  store = await openDirectory(dir);
  try {
    const after = await store.read(dump);
    assert.equal(canonicalize(after), canonicalize(before));
    assert.deepEqual(after.revisions, [first.row, second.row]);
    assert.deepEqual(after.operations, [first.entry, second.entry]);
    assert.deepEqual(after.events, [first.event, second.event]);
    assert.equal(after.heads[0].revisionId, "r2");
    assert.deepEqual(await store.read(history), indexed);
  } finally {
    await store.close();
  }
});

test("postgres store: after a process is killed inside a transaction, the committed operation is whole and the open one is gone", { timeout: 60_000 }, async () => {
  const dir = await tempDir();
  const at = (path) => JSON.stringify(new URL(path, import.meta.url).href);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { openPostgresStore } from ${at("../dist/persistence/postgres/index.js")};
    import { openPglite } from ${at("./support/persistence/pglite.mjs")};
    import { writeOne } from ${at("./support/persistence/conformance.mjs")};
    const store = await openPostgresStore({ client: await openPglite(process.argv[1]) });
    await store.transact((tx) => writeOne(tx, { subjectId: "kept", revisionId: "kept", operationRef: "kept" }));
    await store.transact(async (tx) => {
      await writeOne(tx, { subjectId: "lost", revisionId: "lost", operationRef: "lost" });
      process.stdout.write("appended");
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    });`, dir], { stdio: ["ignore", "pipe", "pipe"] });
  let [out, err] = ["", ""];
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.stdout.on("data", (chunk) => {
    out += chunk;
    if (out.includes("appended")) child.kill("SIGKILL");
  });
  const signal = await new Promise((resolve, reject) => { child.on("error", reject); child.on("close", (_, s) => resolve(s)); });
  assert.equal(signal, "SIGKILL", err);
  const store = await openDirectory(dir);
  try {
    const state = await store.read(dump);
    assert.deepEqual(state.counts, { revisions: 1, subjects: 1, operations: 1, events: 1 });
    assert.equal(state.operations[0].operationRef, "kept");
    const page = await store.read((r) => r.discover({ kind: "type", recordType: "artifact" }));
    assert.deepEqual(page.items, state.revisions);
    assert.equal(page.index.indexedThrough, 1);
    await store.transact((tx) => writeOne(tx, { subjectId: "lost", revisionId: "lost", operationRef: "lost" }));
    assert.equal((await store.read((r) => r.counts())).operations, 2);
  } finally {
    await store.close();
  }
});
