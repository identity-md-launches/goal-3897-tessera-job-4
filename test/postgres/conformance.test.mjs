import { AsyncLocalStorage } from "node:async_hooks";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { dump, storeConformance, writeOne } from "../support/persistence/conformance.mjs";
import { sandbox } from "../support/persistence/real-postgres.mjs";

// Reuse every existing conformance case, including reopen, without editing the
// offline suite. Context-local fixtures remain isolated if concurrency changes.
const fixtures = new AsyncLocalStorage();
storeConformance((name, options, body) => test(name, options, async t => {
  const fixture = await sandbox(t);
  await fixtures.run(fixture, body);
}), {
  name: "real PostgreSQL store",
  open: () => fixtures.getStore().store(),
  reopen: async store => {
    await store.close();
    return fixtures.getStore().store(false);
  },
});

test("inspect reads a live head in a read-only session without migrating or changing the store", async t => {
  const fixture = await sandbox(t);
  const url = new URL(process.env.TESSERA_PG_URL);
  url.searchParams.set("options", `-c search_path=${fixture.schema} -c default_transaction_read_only=on`);
  const cli = fileURLToPath(new URL("../../dist/cli/inspect.js", import.meta.url));
  const inspect = () => {
    const result = spawnSync(process.execPath, [cli, "--postgres", "--subject", "subject-1", "--json"], {
      env: { ...process.env, TESSERA_PG_URL: url.href }, encoding: "utf8", timeout: 15000,
    });
    assert.ok(!result.stdout.includes(url.href) && !result.stderr.includes(url.href));
    return result;
  };
  const client = fixture.client();
  assert.equal(inspect().status, 5);
  assert.deepEqual((await client.query("SELECT to_regclass('tessera_schema_migrations') AS migrations")).rows,
    [{ migrations: null }]);
  const store = await fixture.store();
  const { row } = await store.transact(tx => writeOne(tx));
  const before = await store.read(dump);
  const head = () => store.read(reader => reader.discover({ kind: "head", id: row.subjectId }));
  const expected = await head();
  const result = inspect();
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  const page = JSON.parse(result.stdout);
  assert.equal(page.source, "postgres");
  assert.deepEqual(page.items, [row]);
  assert.deepEqual(page.index, expected.index);
  assert.equal(page.index.indexedThrough, 1);
  assert.equal(inspect().stdout, result.stdout);
  assert.deepEqual(await head(), expected);
  assert.deepEqual(await store.read(dump), before);
});
