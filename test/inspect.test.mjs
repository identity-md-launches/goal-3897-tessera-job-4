import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  createArchiveService, createAuthorizer, createMemoryStore, createOperations, subjectIdOf, writeArchiveDir,
} from "../dist/persistence/index.js";
import { TOOL_ID } from "../dist/version.js";
import { id, sample } from "./support/canonical/index.mjs";

const cli = fileURLToPath(new URL("../dist/cli/inspect.js", import.meta.url));
// Preserve the offline check's network guard in CLI subprocesses.
const preloads = process.execArgv.filter((arg, i, argv) =>
  arg === "--import" || argv[i - 1] === "--import" || arg.startsWith("--import="));
const scratch = fileURLToPath(new URL("./scratch/", import.meta.url));
await mkdir(scratch, { recursive: true });
const root = await mkdtemp(join(scratch, "inspect-"));
after(() => rm(root, { recursive: true, force: true }));
const dir = join(root, "archive");
const missing = join(root, "private-missing");
const first = { ...sample("model"), name: "Old\nforged: true\u2028line\u001b[0m" };
const version = sample("model-version");
const second = { ...sample("model"), modelId: id("model", 3), revisionId: id("revision", 3), name: "Café" };
const latest = {
  ...first, name: "New", alternativeNames: ["Café"], revisionId: id("revision", 4),
  previousRevisionId: first.revisionId,
};
const lastTime = "2026-01-01T00:00:00.000Z";

async function archive(path, batches, layout) {
  const actor = { id: "editor" };
  const grant = {
    id: "fixture", actorId: actor.id, recordTypes: "*",
    actions: ["records.create", "records.revise", "archive.export"],
  };
  const store = createMemoryStore();
  let time = "2026-03-01T00:00:00.000Z";
  const options = { store, authorizer: createAuthorizer([grant]), clock: () => time };
  try {
    const ops = createOperations(options);
    for (const [i, records] of batches.entries()) {
      const result = await ops.write(actor, grant, {
        type: i === 0 ? "records.create" : "records.revise", operationRef: "fixture-" + i, records,
        expectedHeads: Object.fromEntries(records.map(r => [subjectIdOf(r), r.previousRevisionId ?? null])),
      });
      assert.equal(result.status, "succeeded", JSON.stringify(result.error));
      time = lastTime; // The ledger, not the wall clock, determines the final operation.
    }
    const exported = await createArchiveService(options).exportArchive(actor, grant);
    assert.equal(exported.status, "succeeded");
    await mkdir(path);
    await writeArchiveDir(path, exported.archive, layout);
  } finally {
    await store.close();
  }
}

before(() => archive(dir, [[first, version, second], [latest]]));

function run(args, expected = 0, url) {
  const result = spawnSync(process.execPath, [...preloads, cli, ...args], {
    encoding: "utf8", timeout: 30000, env: url === undefined ? {} : { TESSERA_PG_URL: url },
  });
  assert.ifError(result.error);
  assert.equal(result.status, expected, result.stderr + result.stdout);
  if (!expected) assert.equal(result.stderr, "");
  return result;
}

const inspect = (...args) => run(["--archive", dir, ...args]).stdout;
const page = (...args) => JSON.parse(inspect(...args, "--json"));
const records = (...args) => page(...args).items.map(row => row.record);

test("inspect help, version and safe usage output", () => {
  assert.match(run(["--help"]).stdout, /^Usage: inspect [\s\S]*TESSERA_PG_URL[\s\S]*4 bad usage[\s\S]*5 archive/);
  assert.equal(run(["--version"]).stdout, TOOL_ID + "\n");
  const bad = run(["--unknown=private"], 4);
  assert.match(bad.stderr, /^Usage: inspect /);
  assert.doesNotMatch(bad.stderr + bad.stdout, /private/);
});

test("head, older revision, ordered history and current type list", () => {
  const subject = ["--subject", first.modelId];
  assert.deepEqual(records(...subject), [latest]);
  assert.deepEqual(records("--revision", first.revisionId), [first]);
  assert.deepEqual(records(...subject, "--history"), [first, latest]);
  assert.deepEqual(records("--type", "model", "--limit", "100"), [second, latest]);
  const one = page(...subject, "--history", "--limit", "1");
  assert.deepEqual(one.items.map(r => r.record), [first]);
  assert.ok(one.nextCursor);
  const two = page(...subject, "--history", "--cursor", one.nextCursor, "--limit", "1");
  assert.deepEqual(two.items.map(r => r.record), [latest]);
  assert.equal(two.nextCursor, null);
  run(["--archive", missing, "--type", "model", "--cursor", one.nextCursor], 4);
});

test("exact NFC and insensitive names include ambiguous aliases once and paginate", () => {
  assert.deepEqual(records("--name", "Cafe\u0301"), [second, latest]);
  assert.deepEqual(records("--name", "CAFÉ"), []);
  assert.deepEqual(records("--name", "CAFÉ", "--ignore-case"), [second, latest]);
  const one = page("--name", "Café", "--limit", "1");
  assert.deepEqual(one.items.map(r => r.record), [second]);
  assert.ok(inspect("--name", "Café", "--limit", "1").includes(`nextCursor: "${one.nextCursor}"`));
  assert.deepEqual(records("--name", "Café", "--cursor", one.nextCursor), [latest]);
});

test("default and maximum pages resume strictly after the last displayed revision", async () => {
  const many = join(root, "many");
  const models = Array.from({ length: 101 }, (_, i) => ({
    ...sample("model"), modelId: id("model", i + 1), revisionId: id("revision", i + 1),
  }));
  await archive(many, [models]);
  const list = (...args) => JSON.parse(run(["--archive", many, "--json", "--type", "model", ...args]).stdout);
  const defaults = list();
  assert.equal(defaults.items.length, 25);
  assert.ok(defaults.nextCursor);
  const max = list("--limit", "100");
  assert.equal(max.items.length, 100);
  const last = list("--cursor", max.nextCursor);
  assert.equal(last.nextCursor, null);
  assert.deepEqual([...max.items, ...last.items].map(row => row.record), models);
});

test("one hop reports literal subject and revision pointers in both directions", () => {
  const incoming = page("--incoming", "--subject", first.modelId).items;
  assert.deepEqual(incoming, [{
    sequence: 2, ordinal: 1, subjectId: version.modelVersionId, revisionId: version.revisionId,
    field: "/modelId", kind: "subject", id: first.modelId,
  }]);
  assert.deepEqual(page("--outgoing", "--revision", version.revisionId).items, incoming);
  const prior = page("--outgoing", "--subject", first.modelId).items;
  assert.deepEqual(prior, [{
    sequence: 4, ordinal: 1, subjectId: latest.modelId, revisionId: latest.revisionId,
    field: "/previousRevisionId", kind: "revision", id: first.revisionId,
  }]);
  assert.deepEqual(page("--incoming", "--revision", first.revisionId).items, prior);
  assert.match(inspect("--incoming", "--revision", first.revisionId), /field: "\/previousRevisionId"/);
});

test("misses and an empty records-layout archive have scoped empty results", async () => {
  for (const args of [["--subject", "absent"], ["--revision", id("revision", 77)], ["--type", "source"]]) {
    const result = page(...args);
    assert.deepEqual(result.items, []);
    assert.equal(result.message, "not in this store");
    assert.equal(result.nextCursor, null);
  }
  const empty = join(root, "empty");
  await archive(empty, [], "records");
  const args = ["--archive", empty, "--type", "model"];
  const result = JSON.parse(run([...args, "--json"]).stdout);
  assert.deepEqual(result.index, { indexedThrough: 0, updatedAt: null });
  assert.match(run(args).stdout, /not in this store/);
});

test("both formats are repeatable, line safe and preserve every archive file", async () => {
  async function bytes() {
    return Promise.all((await readdir(dir)).sort().map(async name => [name, await readFile(join(dir, name))]));
  }
  const original = await bytes();
  const args = ["--revision", first.revisionId];
  const text = inspect(...args);
  assert.equal(inspect(...args), text);
  assert.match(text, /index.updatedAt \(source-ledger time\): "2026-01-01/);
  assert.match(text, /no verification, admission, trust/);
  assert.doesNotMatch(text, /\nforged|[\u2028\u001b]/);
  assert.deepEqual(JSON.parse(text.match(/^  record: (.+)$/m)[1]), first);
  const json = inspect(...args, "--json");
  assert.equal(inspect(...args, "--json"), json);
  assert.equal(json.trimEnd().split(/[\n\u2028\u2029]/).length, 1);
  const result = JSON.parse(json);
  assert.equal(result.timeBasis, "source-ledger");
  assert.deepEqual(result.index, { indexedThrough: 4, updatedAt: lastTime });
  assert.deepEqual(result.items[0].record, first);
  assert.deepEqual(await bytes(), original);
});

function checkFailure(args, code, url) {
  const { stderr, stdout } = run([...args, "--json"], code, url);
  assert.doesNotMatch(stderr + stdout, /private|postgresql:|Error:|ENOENT/);
  assert.deepEqual(JSON.parse(stdout), {
    toolId: TOOL_ID, reasonCode: code === 4 ? "bad-usage" : "store-error", exitCode: code,
  });
}

test("bad options and cursors fail before opening a missing source", () => {
  for (const args of [[], ["--revision", "private"], ["--type", "model", "--limit", "101"],
    ["--name", "private", "--cursor", "private"], ["--postgres", "--subject", "private"]]) {
    checkFailure(["--archive", missing, ...args], 4);
  }
  checkFailure(["--archive", missing, "--type", "model"], 5);
});

test("invalid archive layout, encoding and contents are usage errors", async () => {
  const broken = join(root, "broken");
  const args = ["--archive", broken, "--type", "model"];
  await archive(broken, []);
  await writeFile(join(broken, "revisions.jsonl"), "private\n");
  checkFailure(args, 4);
  await writeFile(join(broken, "manifest.json"), Buffer.of(255));
  checkFailure(args, 4);
  await writeFile(join(broken, "private"), "");
  checkFailure(args, 4);
});

test("inspect checks the combined archive size before decoding and leaves files untouched", async () => {
  const path = join(root, "private-large");
  const args = ["--archive", path, "--type", "model"];
  await archive(path, []);
  // Invalid UTF-8 in the first file distinguishes reaching the decoder (4)
  // from failing preflight (5), without reading the large sparse files.
  await writeFile(join(path, "manifest.json"), Buffer.of(255));
  const half = 128 * 1024 * 1024;
  const revisions = join(path, "revisions.jsonl");
  await truncate(join(path, "operations.jsonl"), half);
  await truncate(revisions, half - 1);
  async function snapshot() {
    return Promise.all((await readdir(path)).sort().map(async name => {
      const { size, mtimeNs, ctimeNs } = await stat(join(path, name), { bigint: true });
      return { name, size, mtimeNs, ctimeNs };
    }));
  }
  const atLimit = await snapshot();
  assert.equal(atLimit.reduce((sum, file) => sum + file.size, 0n), 268435456n);
  checkFailure(args, 4);
  assert.deepEqual(await snapshot(), atLimit);
  await truncate(revisions, half);
  const over = await snapshot();
  assert.equal(over.reduce((sum, file) => sum + file.size, 0n), 268435457n);
  checkFailure(args, 5);
  assert.match(run(args, 5).stderr, /store-error.*256 MiB/);
  assert.deepEqual(await snapshot(), over);
});

test("inspect validates authority ports and every decoded port override before connecting", () => {
  const args = ["--postgres", "--type", "model"];
  const base = "postgresql://private@localhost";
  const db = "/db?host=" + encodeURIComponent(missing);
  for (const port of ["abc", "5432x", "0", "65536", "-1", "1.5", "1e2", ""]) {
    checkFailure(args, 4, base + ":" + port + db + "&port=5432");
    checkFailure(args, 4, base + db + "&port=" + port);
  }
  for (const query of ["port=abc&port=5432", "port=5432&port=abc", "p%6Frt=12%78", "port=%2B1"]) {
    checkFailure(args, 4, base + db + "&" + query);
  }
  if (process.platform !== "win32") {
    checkFailure(args, 5, base + ":1" + db + "&port=65535&port=1");
    checkFailure(args, 5, base + ":65535" + db);
  }
});

test("PostgreSQL URL errors and an unreachable Unix socket never expose connection details", () => {
  const args = ["--postgres", "--type", "model"];
  for (const url of [undefined, "private", "https://private", "postgresql://", "postgres://private:99999/db",
    "postgresql://private/%ZZ", "postgres://private:/db", "postgres://private/db#fragment"]) {
    checkFailure(args, 4, url);
  }
  // A non-existent directory forces a real driver error without opening a TCP connection.
  if (process.platform !== "win32") {
    checkFailure(args, 5, "postgresql://private@localhost/db?host=" + encodeURIComponent(missing));
  }
});
