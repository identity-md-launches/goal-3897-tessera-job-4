#!/usr/bin/env node
import { access, constants, lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import {
  createMemoryStore, createPgSqlClient, discover, openPostgresStore, prepareDiscovery,
  readArchive, readArchiveDir, type DiscoveryQuery, type DiscoveryResult,
} from "../persistence/index.js";
import { TOOL_ID } from "../version.js";
import {
  INSPECT_EXIT_CODES, inspectHelp, inspectUsage, parseInspectOptions,
  type InspectQuery, type InspectSource,
} from "./inspect-options.js";

function discoveryQuery(input: InspectQuery): DiscoveryQuery {
  if (input.kind === "head") return { kind: "head", id: input.subjectId };
  if (input.kind === "revision") return { kind: "revision", id: input.revisionId };
  const page = input.cursor === undefined ? { limit: input.limit } : { limit: input.limit, cursor: input.cursor };
  switch (input.kind) {
    case "history": return { kind: "history", id: input.subjectId, ...page };
    case "list": return { kind: "type", recordType: input.recordType, ...page };
    case "name": return { kind: "name", name: input.name, match: input.ignoreCase ? "insensitive" : "exact", ...page };
    case "incoming":
    case "outgoing": {
      const { target } = input;
      return {
        kind: input.kind === "incoming" ? "inbound" : "outbound", targetKind: target.kind,
        id: target.kind === "subject" ? target.subjectId : target.revisionId, ...page,
      };
    }
  }
}

class UsageError extends Error {}
class ArchiveTooLarge extends Error {}

const ARCHIVE_LIMIT_MIB = 256;

// Only failures during input validation are usage errors. Store failures
// (including a pending migration) must retain their separate exit status.
function validate<T>(parse: () => T): T {
  try {
    return parse();
  } catch {
    throw new UsageError();
  }
}

function validPort(port: string): boolean {
  return /^[0-9]+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535;
}

function postgresUrl(): string {
  const value = process.env.TESSERA_PG_URL;
  if (!value || /[\s\p{Cc}#\\]/u.test(value)) throw new UsageError();
  const authority = /^postgres(?:ql)?:\/\/([^/?]*)/i.exec(value)?.[1];
  if (authority === undefined || authority.endsWith(":")) throw new UsageError();
  return validate(() => {
    const url = new URL(value);
    // pg accepts query overrides. Check every occurrence, including shadowed values.
    if ((url.port && !validPort(url.port)) || !url.searchParams.getAll("port").every(validPort)) {
      throw new UsageError();
    }
    // URL alone accepts malformed percent escapes. pg decodes them on connect.
    if (decodeURIComponent(value).includes("\0") || !(url.hostname || url.searchParams.get("host"))) {
      throw new UsageError();
    }
    return value;
  });
}

async function checkArchiveSize(directory: string): Promise<void> {
  let bytes = 0;
  let count = 0;
  for await (const entry of await opendir(directory)) {
    // Both layouts contain a manifest and three data files.
    if (++count > 4 || !entry.isFile()) throw new UsageError();
    const file = await lstat(join(directory, entry.name));
    if (!file.isFile()) throw new UsageError();
    bytes += file.size;
    if (bytes > ARCHIVE_LIMIT_MIB * 1024 * 1024) throw new ArchiveTooLarge();
  }
}

async function fromArchive(directory: string, query: DiscoveryQuery): Promise<DiscoveryResult> {
  await checkArchiveSize(directory);
  const archive = await readArchiveDir(directory).catch(async () => {
    // readArchiveDir folds I/O errors into archive-invalid. Recheck directory
    // and file access only on failure, without following non-file entries.
    let count = 0;
    for await (const entry of await opendir(directory)) {
      if (++count > 4 || !entry.isFile()) break;
      await access(join(directory, entry.name), constants.R_OK);
    }
    throw new UsageError();
  });
  const { operations, revisions } = validate(() => readArchive(archive));
  const store = createMemoryStore({ sourceWatermark: operations.at(-1)?.committedAt });
  try {
    if (revisions.length) await store.transact(tx => tx.appendRevisions(revisions));
    return await store.read(reader => discover(reader, query));
  } finally {
    await store.close();
  }
}

async function fromPostgres(query: DiscoveryQuery): Promise<DiscoveryResult> {
  const client = createPgSqlClient(postgresUrl());
  try {
    const store = await openPostgresStore({ client, migrate: false });
    try {
      return await store.read(reader => discover(reader, query));
    } finally {
      await store.close();
    }
  } finally {
    await client.close();
  }
}

// Keep each value on one line, including Unicode line breaks and terminal controls.
function encode(value: unknown): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g,
    c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

function report(source: InspectSource, result: DiscoveryResult, json: boolean): string {
  const { index, items, nextCursor } = result;
  const timeBasis = source.kind === "archive" ? "source-ledger" : "index";
  const notice = "Record validity implies no verification, admission, trust, availability or ranking.";
  const message = items.length ? null : "not in this store";
  if (json) return encode({ toolId: TOOL_ID, source: source.kind, timeBasis, index, items, nextCursor, message, notice });
  const lines = [
    `toolId: ${TOOL_ID}`, `source: ${source.kind}`, `index.indexedThrough: ${index.indexedThrough}`,
    `index.updatedAt (${timeBasis} time): ${encode(index.updatedAt)}`,
  ];
  if (message) lines.push(message);
  for (const item of items) {
    lines.push("record" in item ? "Revision" : "Reference");
    for (const [key, value] of Object.entries(item)) lines.push(`  ${key}: ${encode(value)}`);
  }
  lines.push(`nextCursor: ${encode(nextCursor)}`, notice);
  return lines.join("\n");
}

function failure(json: boolean, usage: boolean, oversized = false): void {
  const exitCode = usage ? INSPECT_EXIT_CODES.usage : INSPECT_EXIT_CODES.store;
  const reasonCode = usage ? "bad-usage" : "store-error";
  const detail = oversized ? ` (archive exceeds ${ARCHIVE_LIMIT_MIB} MiB)` : "";
  console.error(usage ? inspectUsage : "inspect: store-error" + detail);
  if (json) console.log(encode({ toolId: TOOL_ID, reasonCode, exitCode }));
  process.exitCode = exitCode;
}

const options = parseInspectOptions(process.argv.slice(2));
if (options.kind === "help") console.log(inspectHelp);
else if (options.kind === "version") console.log(TOOL_ID);
else if (options.kind === "error") failure(options.json, true);
else {
  const { source, json } = options;
  const query = discoveryQuery(options.query);
  try {
    // Reject even a well-formed cursor bound to another query before any I/O.
    validate(() => prepareDiscovery(query));
    const result = source.kind === "archive" ? await fromArchive(source.directory, query) : await fromPostgres(query);
    console.log(report(source, result, json));
    process.exitCode = INSPECT_EXIT_CODES.success;
  } catch (error) {
    failure(json, error instanceof UsageError, error instanceof ArchiveTooLarge);
  }
}
