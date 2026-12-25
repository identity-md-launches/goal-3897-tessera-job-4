import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  DEFAULT_LIMIT, MAX_LIMIT, INSPECT_EXIT_CODES, inspectHelp, inspectUsage, parseInspectOptions,
} from "../dist/cli/inspect-options.js";
import { SUBJECT_FIELDS } from "../dist/persistence/contracts.js";

const read = path => JSON.parse(readFileSync(new URL("../" + path, import.meta.url), "utf8"));
const { revisionId } = read("fixtures/canonical/model/valid/minimal.json");
const pg = ["--postgres"];
const list = ["--type", "model"];

function query(...args) {
  const result = parseInspectOptions(Object.freeze([...pg, ...args]));
  assert.equal(result.kind, "inspect");
  assert.deepEqual(result.source, { kind: "postgres" });
  assert.equal(result.json, false);
  return result.query;
}

function invalid(...args) {
  assert.deepEqual(parseInspectOptions(args), {
    kind: "error", reasonCode: "bad-usage", json: args.includes("--json"),
  }, JSON.stringify(args));
}

test("package, root lock entry and scripts register inspect alongside verify", () => {
  const pkg = read("package.json");
  const bin = { inspect: "dist/cli/inspect.js", verify: "dist/cli/verify.js" };
  assert.deepEqual(pkg.bin, bin);
  assert.deepEqual(read("package-lock.json").packages[""].bin, bin);
  for (const [name, path] of Object.entries(bin)) assert.equal(pkg.scripts[name], "node " + path);
});

test("help and version stand alone, with bounded claims and documented statuses", () => {
  assert.deepEqual(parseInspectOptions(["--help"]), { kind: "help" });
  assert.deepEqual(parseInspectOptions(["--version"]), { kind: "version" });
  assert.ok(inspectHelp.startsWith(inspectUsage));
  assert.deepEqual(INSPECT_EXIT_CODES, { success: 0, usage: 4, store: 5 });
  for (const phrase of ["0 success", "4 bad usage", "5 archive or store failure", "not in this store",
    "no verification, admission, trust, availability or ranking", "TESSERA_PG_URL", "alternativeNames"]) {
    assert.ok(inspectHelp.includes(phrase));
  }
  for (const flag of ["--help", "--version"]) {
    invalid(flag, "--json");
    invalid(...pg, ...list, flag);
    invalid(flag, flag);
  }
});

test("head preserves opaque subject text even when it resembles a revision or option", () => {
  for (const subjectId of ["__proto__", " a\0b\n", "e\u0301", revisionId, "--json", "-x", "a=b"]) {
    assert.deepEqual(query("--subject=" + subjectId), { kind: "head", subjectId });
    assert.deepEqual(query("--subject=" + subjectId, "--history"), { kind: "history", subjectId, limit: 25 });
  }
  assert.deepEqual(query("--revision", revisionId), { kind: "revision", revisionId });
});

test("archive, JSON and NFC name matching preserve spacing and case", () => {
  for (const ignoreCase of [true, false]) {
    const args = ["--json", "--name", " Cafe\u0301 ", "--archive=dir one", "--cursor=a+b/=", "--limit", "1"];
    if (ignoreCase) args.push("--ignore-case");
    assert.deepEqual(parseInspectOptions(args), {
      kind: "inspect", source: { kind: "archive", directory: "dir one" }, json: true,
      query: { kind: "name", name: " Café ", ignoreCase, limit: 1, cursor: "a+b/=" },
    });
  }
});

test("traversal has one explicit direction and ID namespace", () => {
  for (const kind of ["incoming", "outgoing"]) {
    for (const target of [{ kind: "subject", subjectId: revisionId }, { kind: "revision", revisionId }]) {
      assert.deepEqual(query("--" + kind, "--" + target.kind, revisionId, "--limit=100", "--cursor", "next"),
        { kind, target, limit: 100, cursor: "next" });
    }
  }
});

test("list uses canonical types and strict collection page boundaries", () => {
  assert.equal(DEFAULT_LIMIT, 25);
  assert.equal(MAX_LIMIT, 100);
  for (const recordType of Object.keys(SUBJECT_FIELDS)) {
    assert.deepEqual(query("--type", recordType), { kind: "list", recordType, limit: 25 });
  }
  for (const limit of ["0", "01", "-1", "+1", "1.5", "1e2", "0x10", " 2", "2\n", "101", "9".repeat(400)]) {
    invalid(...pg, ...list, "--limit=" + limit);
  }
  for (const cursor of ["", " ", "a b", "a\0", "next\n"]) invalid(...pg, ...list, "--cursor=" + cursor);
  for (const single of [["--subject", "a"], ["--revision", revisionId]]) {
    invalid(...pg, ...single, "--limit=25");
    invalid(...pg, ...single, "--cursor=next");
  }
});

test("reject malformed revisions, inherited type names and blank or ill-formed values", () => {
  for (const bad of ["r", revisionId + "\n", revisionId.replace("-4", "-5"),
    revisionId.replace("-8", "-7"), revisionId.slice(0, -1) + "A"]) {
    invalid(...pg, "--revision", bad);
    invalid(...pg, "--incoming", "--revision", bad);
  }
  for (const type of ["Model", "unknown", "__proto__", "toString"]) invalid(...pg, "--type", type);
  for (const value of ["", " \t", "\ud800"]) {
    for (const arg of ["--subject", "--name", "--revision"]) invalid(...pg, arg, value);
    invalid("--archive", value, ...list);
  }
  invalid("--archive", "a\0b", ...list);
});

test("usage errors discard diagnostics and connection strings even in JSON mode", () => {
  const url = "postgresql://example.invalid/db";
  invalid("--postgres", url, ...list, "--json");
  invalid("--postgres=" + url, ...list);
  invalid("--archive", url, ...list);
  invalid("--url", url, ...pg, ...list);
  assert.equal(inspectHelp.includes(url), false);
});

test("reject missing, repeated, unknown and conflicting arguments", () => {
  invalid();
  invalid(...list);
  invalid(...pg);
  invalid(...pg, "--archive", "dir", ...list);
  for (const args of [
    ["--subject"], ["--name", "--json"], ["--history"], ["--incoming"], ["--outgoing"],
    [...list, "--"], [...list, "extra"], [...list, "-j"], [...list, "--json=true"], [...list, "--unknown"],
    [...list, "--ignore-case"], [...list, "--history"], [...list, "--incoming"], [...list, "--name", "x"],
    ["--revision", revisionId, "--history"], ["--subject=x", "--incoming", "--outgoing"],
    ["--subject=x", "--history", "--outgoing"], ["--subject=x", "--revision", revisionId],
    ["--subject=x", "--subject", "y"], [...list, "--type=model"], [...list, "--postgres"],
    [...list, "--json", "--json"], [...list, "--limit=1", "--limit=1"], [...list, "--cursor=a", "--cursor=b"],
  ]) invalid(...pg, ...args);
});
