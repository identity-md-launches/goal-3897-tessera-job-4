import { parseArgs } from "node:util";
import { SUBJECT_FIELDS, type RecordType, type RevisionId, type SubjectId } from "../persistence/contracts.js";

export const INSPECT_EXIT_CODES = Object.freeze({ success: 0, usage: 4, store: 5 });
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;

export const inspectUsage = "Usage: inspect (--archive DIR | --postgres) QUERY [--json]";
export const inspectHelp = [
  inspectUsage,
  "Read stored records from an archive directory or PostgreSQL (--postgres uses TESSERA_PG_URL only).",
  "Choose one query:",
  "  --subject ID                    Current head for an opaque subject ID",
  "  --revision URN                  One revision, including older revisions",
  "  --subject ID --history          Revision history [page]",
  "  --type TYPE                     List records by type [page]",
  "  --name NAME [--ignore-case]     All models matching name or alternativeNames [page]",
  "                                  Exact after NFC by default, optionally case-insensitive",
  "  (--incoming | --outgoing) (--subject ID | --revision URN)",
  "                                  One hop along recorded references, by field [page]",
  "Revision URNs use urn:tessera:revision:<lowercase UUIDv4>.",
  "Use --subject=ID for IDs starting with a dash.",
  `Types: ${Object.keys(SUBJECT_FIELDS).join(", ")}`,
  `[page] allows --cursor TOKEN and --limit N (1–${MAX_LIMIT}, default ${DEFAULT_LIMIT}).`,
  "  --json     Print one JSON result",
  "  --help     Show this help (alone)",
  "  --version  Show the tool identifier (alone)",
  "",
  "Record validity implies no verification, admission, trust, availability or ranking.",
  "Inspect exit codes:",
  `  ${INSPECT_EXIT_CODES.success} success, including empty (not in this store)`,
  `  ${INSPECT_EXIT_CODES.usage} bad usage or malformed input`,
  `  ${INSPECT_EXIT_CODES.store} archive or store failure`,
].join("\n");

export type InspectSource = { kind: "archive"; directory: string } | { kind: "postgres" };
export type InspectTarget = { kind: "subject"; subjectId: SubjectId } | { kind: "revision"; revisionId: RevisionId };
export type InspectPage = { limit: number; cursor?: string };
export type InspectQuery =
  | { kind: "head"; subjectId: SubjectId }
  | { kind: "revision"; revisionId: RevisionId }
  | (InspectPage & (
    | { kind: "history"; subjectId: SubjectId }
    | { kind: "list"; recordType: RecordType }
    | { kind: "name"; name: string; ignoreCase: boolean }
    | { kind: "incoming" | "outgoing"; target: InspectTarget }
  ));
export type InspectOptions =
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "error"; reasonCode: "bad-usage"; json: boolean }
  | { kind: "inspect"; source: InspectSource; query: InspectQuery; json: boolean };

// Matches record-common.v1.schema.json#/$defs/revisionId. Subject IDs have no such grammar.
function isRevisionId(value: string): value is RevisionId {
  return /^urn:tessera:revision:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

function isRecordType(value: string): value is RecordType {
  return Object.hasOwn(SUBJECT_FIELDS, value);
}

function readOptions(args: readonly string[]) {
  return parseArgs({
    args: [...args], strict: true, allowPositionals: false, tokens: true,
    options: {
      archive: { type: "string" }, postgres: { type: "boolean" },
      subject: { type: "string" }, revision: { type: "string" },
      history: { type: "boolean" }, incoming: { type: "boolean" }, outgoing: { type: "boolean" },
      type: { type: "string" }, name: { type: "string" }, "ignore-case": { type: "boolean" },
      limit: { type: "string" }, cursor: { type: "string" }, json: { type: "boolean" },
    },
  });
}

function queryFor(v: ReturnType<typeof readOptions>["values"]): InspectQuery | undefined {
  if ([v.subject, v.revision, v.type, v.name].filter(Boolean).length !== 1) return;
  if ([v.incoming, v.outgoing, v.history].filter(Boolean).length > 1) return;
  if (v["ignore-case"] && !v.name) return;
  if (v.limit !== undefined && !/^[1-9][0-9]*$/.test(v.limit)) return;
  const limit = v.limit === undefined ? DEFAULT_LIMIT : Number(v.limit);
  if (limit > MAX_LIMIT || (v.cursor && /[\s\p{Cc}]/u.test(v.cursor))) return;
  const page: InspectPage = v.cursor ? { limit, cursor: v.cursor } : { limit };

  if (v.history) return v.subject ? { kind: "history", subjectId: v.subject, ...page } : undefined;
  if (v.incoming || v.outgoing) {
    const kind = v.incoming ? "incoming" : "outgoing";
    if (v.subject) return { kind, target: { kind: "subject", subjectId: v.subject }, ...page };
    if (v.revision && isRevisionId(v.revision)) {
      return { kind, target: { kind: "revision", revisionId: v.revision }, ...page };
    }
    return;
  }
  if (v.type && isRecordType(v.type)) return { kind: "list", recordType: v.type, ...page };
  if (v.name) return { kind: "name", name: v.name.normalize("NFC"), ignoreCase: !!v["ignore-case"], ...page };
  if (v.limit || v.cursor) return;
  if (v.subject) return { kind: "head", subjectId: v.subject };
  if (v.revision && isRevisionId(v.revision)) return { kind: "revision", revisionId: v.revision };
  return undefined;
}

/** Takes argv after the executable. Never expose parseArgs diagnostics, which can include secrets. */
export function parseInspectOptions(args: readonly string[]): InspectOptions {
  if (args.length === 1 && args[0] === "--help") return { kind: "help" };
  if (args.length === 1 && args[0] === "--version") return { kind: "version" };
  const error = { kind: "error", reasonCode: "bad-usage", json: args.includes("--json") } as const;
  let parsed;
  try {
    parsed = readOptions(args);
  } catch {
    return error;
  }
  const seen = new Set<string>();
  for (const token of parsed.tokens) {
    if (token.kind !== "option" || seen.has(token.name)) return error;
    seen.add(token.name);
    if (token.value !== undefined && (!token.value.trim() || !token.value.isWellFormed())) return error;
  }
  const v = parsed.values;
  if (!!v.archive === !!v.postgres) return error;
  if (v.archive && (/^postgres(?:ql)?:/i.test(v.archive.trimStart()) || v.archive.includes("\0"))) return error;
  const source: InspectSource = v.archive ? { kind: "archive", directory: v.archive } : { kind: "postgres" };
  const query = queryFor(v);
  return query ? { kind: "inspect", source, query, json: !!v.json } : error;
}
