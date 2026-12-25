// Toolchain foundation checks (AC-1, AC-2): pins, installed versions, lock
// integrity, vendored tarballs, strict compilation, and script/pipeline wiring.
// Runs offline; needs `npm run install:offline` (and for the dist check, a build)
// which `npm run check` performs first.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");
const readJson = (rel) => JSON.parse(read(rel));
const pkg = readJson("package.json");
const lock = readJson("package-lock.json");
const manifest = readJson("vendor/npm/manifest.json");
const EXACT = /^\d+\.\d+\.\d+$/;
const VENDOR_SPEC = /^file:vendor\/npm\/[A-Za-z0-9._-]+\.tgz$/;
const sri = (file) => "sha512-" + createHash("sha512").update(readFileSync(file)).digest("base64");
const lockPackages = Object.entries(lock.packages).filter(([k]) => k !== "");

test("Node.js LTS is pinned to an exact patch in .nvmrc and engines", () => {
  const nvmrc = read(".nvmrc").trim();
  assert.match(nvmrc, EXACT, ".nvmrc must be an exact x.y.z version");
  assert.equal(Number(nvmrc.split(".")[0]) % 2, 0, "pinned Node.js major must be an LTS (even) line");
  assert.equal(pkg.engines?.node, nvmrc, "engines.node must equal .nvmrc");
  assert.equal(lock.packages[""].engines?.node, nvmrc, "lockfile root engines must match");
});

test("running Node.js matches the pin (exact under TESSERA_STRICT_RUNTIME, same major otherwise)", () => {
  const pinned = read(".nvmrc").trim();
  const running = process.versions.node;
  if (process.env.TESSERA_STRICT_RUNTIME === "1") {
    assert.equal(running, pinned);
  } else {
    assert.equal(running.split(".")[0], pinned.split(".")[0], `running ${running}, pinned ${pinned}`);
    if (running !== pinned) test.diagnostic?.(`running Node.js ${running} differs from pinned ${pinned} (patch level)`);
  }
});

test("npm is pinned via packageManager and engines", () => {
  assert.match(pkg.packageManager ?? "", /^npm@\d+\.\d+\.\d+$/);
  const npmPin = pkg.packageManager.slice(4);
  assert.equal(pkg.engines?.npm, npmPin);
  const npmCli = process.env.npm_execpath;
  const res = npmCli && /npm-cli\.js$/.test(npmCli)
    ? spawnSync(process.execPath, [npmCli, "--version"], { encoding: "utf8" })
    : spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(res.status, 0, res.stderr);
  const running = res.stdout.trim();
  if (process.env.TESSERA_STRICT_RUNTIME === "1") assert.equal(running, npmPin);
  else assert.equal(running.split(".")[0], npmPin.split(".")[0], `npm ${running}, pinned ${npmPin}`);
});

test("package is private ESM with the required scripts and bin wiring", () => {
  assert.equal(pkg.private, true);
  assert.equal(pkg.type, "module");
  assert.deepEqual(pkg.bin, { inspect: "dist/cli/inspect.js", verify: "dist/cli/verify.js" });
  assert.equal(pkg.scripts["install:offline"], "npm ci --offline --ignore-scripts --no-audit --no-fund");
  assert.equal(pkg.scripts.typecheck, "tsc -p tsconfig.json --noEmit");
  assert.equal(pkg.scripts.build, "tsc -p tsconfig.json");
  assert.equal(pkg.scripts.test, "node --test test/*.test.mjs");
  assert.equal(pkg.scripts.verify, "node dist/cli/verify.js");
  assert.equal(pkg.scripts.inspect, "node dist/cli/inspect.js");
  assert.equal(pkg.scripts.check, "node scripts/check.mjs");
  for (const hook of ["preinstall", "install", "postinstall", "prepare", "prepublish", "preprepare", "postprepare", "prepack", "postpack"]) {
    assert.equal(pkg.scripts[hook], undefined, `lifecycle hook "${hook}" is not allowed`);
  }
});

test("every dependency is pinned to a vendored tarball (direct and transitive)", () => {
  const direct = { ...pkg.dependencies, ...pkg.devDependencies };
  assert.deepEqual(Object.keys(direct).sort(), ["@electric-sql/pglite", "@types/node", "@types/pg", "ajv", "ajv-formats", "pg", "typescript"]);
  for (const [name, spec] of Object.entries({ ...direct, ...pkg.overrides })) {
    assert.match(spec, VENDOR_SPEC, `${name} must resolve to vendor/npm`);
  }
  const majors = { typescript: "6", "@types/node": read(".nvmrc").split(".")[0], ajv: "8", "ajv-formats": "3" };
  for (const [name, major] of Object.entries(majors)) {
    const entry = lock.packages[`node_modules/${name}`];
    assert.ok(entry, `${name} missing from lock`);
    assert.match(entry.version, EXACT);
    assert.equal(entry.version.split(".")[0], major, `${name} major`);
  }
});

test("lockfile is complete, integrity-pinned, offline-resolvable and hook-free", () => {
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.version, pkg.version);
  assert.ok(lockPackages.length >= 4);
  for (const [key, entry] of lockPackages) {
    assert.match(key, /^node_modules\//, `${key}: no linked or workspace packages`);
    assert.ok(!entry.link, `${key} must not be a link`);
    assert.match(entry.resolved ?? "", VENDOR_SPEC, `${key} must resolve to vendor/npm`);
    assert.match(entry.integrity ?? "", /^sha512-[A-Za-z0-9+/]+={0,2}$/, `${key} integrity`);
    assert.ok(!entry.hasInstallScript, `${key} has an install script`);
    const file = path.join(ROOT, entry.resolved.slice("file:".length));
    assert.ok(existsSync(file), `${key}: ${entry.resolved} missing`);
    assert.equal(sri(file), entry.integrity, `${key}: tarball bytes differ from lock integrity`);
  }
});

test("vendor/npm holds exactly the locked tarballs, with origins, integrity and licenses", () => {
  const tarballs = readdirSync(path.join(ROOT, "vendor/npm")).filter((f) => f.endsWith(".tgz")).sort();
  const locked = lockPackages.map(([, e]) => e.resolved.replace("file:vendor/npm/", "")).sort();
  assert.deepEqual(tarballs, locked, "no unlocked or missing tarballs");
  assert.equal(manifest.packages.length, lockPackages.length);
  for (const m of manifest.packages) {
    const entry = lock.packages[`node_modules/${m.name}`];
    assert.ok(entry, `${m.name} in manifest but not lock`);
    assert.equal(m.version, entry.version);
    assert.equal(`file:vendor/npm/${m.file}`, entry.resolved);
    assert.equal(m.integrity, entry.integrity);
    assert.equal(m.license, entry.license);
    assert.ok(typeof m.license === "string" && m.license.length > 0, `${m.name} license`);
    const base = m.name.split("/").pop();
    assert.equal(m.origin, `https://registry.npmjs.org/${m.name}/-/${base}-${m.version}.tgz`);
  }
});

test("installed node_modules match the lock exactly", () => {
  for (const [key, entry] of lockPackages) {
    const manifestPath = path.join(ROOT, key, "package.json");
    assert.ok(existsSync(manifestPath), `${key} not installed; run npm run install:offline`);
    const installed = JSON.parse(readFileSync(manifestPath, "utf8"));
    assert.equal(installed.version, entry.version, `${key} installed version`);
  }
  const hidden = JSON.parse(readFileSync(path.join(ROOT, "node_modules/.package-lock.json"), "utf8"));
  for (const [key, entry] of lockPackages) {
    assert.equal(hidden.packages[key]?.integrity, entry.integrity, `${key} installed integrity`);
  }
});

test("tsconfig enforces strict NodeNext compilation from src to dist", () => {
  const { compilerOptions: o, include } = readJson("tsconfig.json");
  assert.equal(o.module, "NodeNext");
  assert.equal(o.moduleResolution, "NodeNext");
  assert.equal(o.strict, true);
  assert.equal(o.noEmitOnError, true);
  assert.equal(o.rootDir, "src");
  assert.equal(o.outDir, "dist");
  assert.deepEqual(include, ["src/**/*.ts"]);
});

test("built dist exports tool identity equal to package.json", async () => {
  const built = path.join(ROOT, "dist/version.js");
  assert.ok(existsSync(built), "dist/version.js missing; run npm run build");
  const mod = await import(pathToFileURL(built).href);
  assert.equal(mod.TOOL_NAME, pkg.name);
  assert.equal(mod.TOOL_VERSION, pkg.version);
  assert.equal(mod.TOOL_ID, `${pkg.name}/${pkg.version}`);
  assert.equal(mod.NODE_RUNTIME, read(".nvmrc").trim());
  assert.deepEqual({ ...mod.TOOL_IDENTITY }, { name: pkg.name, version: pkg.version });
});

test("pinned compiler builds strict code against Ajv 2020-12 + ajv-formats, and refuses to emit on error", () => {
  const tsc = path.join(ROOT, "node_modules/typescript/bin/tsc");
  const probe = path.join(ROOT, "dist", `.toolchain-probe-${process.pid}`);
  rmSync(probe, { recursive: true, force: true });
  mkdirSync(path.join(probe, "src"), { recursive: true });
  try {
    writeFileSync(path.join(probe, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(path.join(probe, "tsconfig.json"), JSON.stringify({
      extends: path.relative(probe, path.join(ROOT, "tsconfig.json")).split(path.sep).join("/"),
      compilerOptions: { rootDir: "src", outDir: "out", typeRoots: [path.join(ROOT, "node_modules/@types")] },
      include: ["src/**/*.ts"],
    }));
    writeFileSync(path.join(probe, "src/probe.ts"), [
      'import { Ajv2020 } from "ajv/dist/2020.js";',
      'import addFormatsModule from "ajv-formats";',
      "const addFormats = addFormatsModule.default;",
      "const ajv = new Ajv2020({ strict: true, allErrors: true });",
      "addFormats(ajv);",
      "const validate = ajv.compile({",
      '  $schema: "https://json-schema.org/draft/2020-12/schema",',
      '  type: "object", additionalProperties: false, required: ["at"],',
      '  properties: { at: { type: "string", format: "date-time" } },',
      "});",
      'export const ok: boolean = validate({ at: "2026-01-01T00:00:00Z" });',
      'export const bad: boolean = validate({ at: "not-a-date" });',
      "",
    ].join("\n"));
    const good = spawnSync(process.execPath, [tsc, "-p", probe], { encoding: "utf8" });
    assert.equal(good.status, 0, good.stdout + good.stderr);
    const out = path.join(probe, "out/probe.js");
    assert.ok(existsSync(out));
    const run = spawnSync(process.execPath, ["--input-type=module", "-e",
      `const m = await import(${JSON.stringify(pathToFileURL(out).href)}); console.log(JSON.stringify([m.ok, m.bad]));`],
      { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout.trim(), "[true,false]");

    rmSync(path.join(probe, "out"), { recursive: true, force: true });
    writeFileSync(path.join(probe, "src/probe.ts"), "export const n: number = (null as unknown as string | undefined).length;\nlet implicit;\nexport function f(x) { return x; }\n");
    const badBuild = spawnSync(process.execPath, [tsc, "-p", probe], { encoding: "utf8" });
    assert.notEqual(badBuild.status, 0, "strict errors must fail compilation");
    assert.match(badBuild.stdout, /TS7006/, "noImplicitAny (strict) must be active");
    assert.ok(!existsSync(path.join(probe, "out/probe.js")), "noEmitOnError must suppress output");
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
});

test("check script fails fast on a missing suite before installing", () => {
  const res = spawnSync(process.execPath, [path.join(ROOT, "scripts/check.mjs"), "--", "test/__missing__.test.mjs"], { cwd: ROOT, encoding: "utf8" });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /missing test suite\(s\): test\/__missing__\.test\.mjs/);
  assert.doesNotMatch(res.stdout, /\[check\] install/);
});

test("check script runs install:offline, typecheck, build and node:test offline", () => {
  const src = read("scripts/check.mjs");
  for (const s of ['"install:offline"', '"typecheck"', '"build"', '"--test"', "npm_config_offline", "npm_config_cache", "ERR_TESSERA_OFFLINE", "handoff"]) {
    assert.ok(src.includes(s), `check.mjs must reference ${s}`);
  }
});

test("test processes run with network disabled under npm run check", { skip: process.env.TESSERA_OFFLINE_CHECK !== "1" && "only under npm run check" }, async () => {
  assert.equal(globalThis.__TESSERA_OFFLINE_GUARD__, true);
  await assert.rejects(fetch("https://registry.npmjs.org/"), (err) => /network access is disabled|ERR_TESSERA_OFFLINE/.test(String(err?.cause?.message ?? err?.message) + (err?.cause?.code ?? "")));
  const net = await import("node:net");
  assert.throws(() => net.connect(443, "example.com"), { code: "ERR_TESSERA_OFFLINE" });
  assert.equal(process.env.npm_config_offline, "true");
  assert.equal(process.env.npm_config_registry, "http://127.0.0.1:9/");
});

test("Azure pipeline: branch pushes, main PRs, clean checkout, pinned Node/npm, npm run check", () => {
  const yml = read("azure-pipelines.yml");
  const nvmrc = read(".nvmrc").trim();
  const npmPin = pkg.packageManager.slice(4);
  assert.match(yml, /^trigger:\n\s+branches:\n\s+include:\n\s+- '\*'/m);
  assert.match(yml, /^pr:\n\s+branches:\n\s+include:\n\s+- main/m);
  assert.match(yml, /- checkout: self\n\s+clean: true/);
  assert.match(yml, /submodules: false/);
  assert.match(yml, new RegExp(`NODE_VERSION: '${nvmrc.replaceAll(".", "\\.")}'`));
  assert.match(yml, new RegExp(`NPM_VERSION: '${npmPin.replaceAll(".", "\\.")}'`));
  assert.match(yml, /task: UseNode@1[\s\S]*version: \$\(NODE_VERSION\)/);
  assert.match(yml, /TESSERA_STRICT_RUNTIME: '1'/);
  assert.match(yml, /^\s+- script: npm run check$/m);
});

test(".gitignore ignores only generated output and installs", () => {
  const lines = read(".gitignore").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  assert.deepEqual(lines.sort(), [".npm-check-cache/", "*.tsbuildinfo", "dist/", "node_modules/"].sort());
});
