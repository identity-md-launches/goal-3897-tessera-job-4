/** Shared query validation, key projection and exclusive keyset pagination. */
import { isProxy } from "node:util/types";
import {
  DEFAULT_DISCOVERY_PAGE, MAX_DISCOVERY_PAGE, PersistenceError, SUBJECT_FIELDS,
  type DiscoveryIndex, type DiscoveryLink, type DiscoveryPage, type DiscoveryQuery,
  type DiscoveryResult, type NameMatch, type RecordType, type StoredRevision, type StoreReader,
} from "./contracts.js";
import { canonicalDigest } from "./jcs.js";
import { recordReferences } from "./references.js";

export interface DiscoveryPosition {
  readonly sequence: number;
  /** Zero for records. */
  readonly ordinal: number;
}

export interface DiscoveryPlan {
  readonly query: DiscoveryQuery;
  readonly limit: number;
  readonly after: DiscoveryPosition;
  readonly binding: string;
}

function invalid(): never {
  throw new PersistenceError("invalid-request", "Invalid discovery query or cursor");
}

function text(value: unknown): string {
  if (typeof value !== "string" || !/\S/u.test(value) || !value.isWellFormed()) invalid();
  return value;
}

// Subject IDs may be arbitrary artifact IDs, even strings that resemble revision IDs.
const revisionPattern = /^urn:tessera:revision:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function identifier(value: unknown, revision: boolean): string {
  const id = text(value);
  if (revision && !revisionPattern.test(id)) invalid();
  return id;
}

/**
 * The lookup key of a model name, for postings and queries on every adapter.
 * Exact is NFC only. Insensitive is NFC, lower, upper, lower, NFC, using the
 * locale-independent mappings. The first lower turns capital ẞ into ß, the upper joins
 * σ with ς and expands ß to SS, and the last lower returns one form of each. The rule
 * also joins dotless ı with i and the ligature ﬁ with fi. Accents stay significant.
 */
export function modelNameKey(value: string, match: NameMatch): string {
  const nfc = value.normalize("NFC");
  if (match === "exact") return nfc;
  return nfc.toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

function criteria(input: Record<string, unknown>): DiscoveryQuery {
  const { kind, id, targetKind, recordType, name } = input;
  switch (kind) {
    case "head":
    case "history":
    case "revision":
      return { kind, id: identifier(id, kind === "revision") };
    case "type":
      if (typeof recordType !== "string" || !Object.hasOwn(SUBJECT_FIELDS, recordType)) invalid();
      return { kind, recordType: recordType as RecordType };
    case "name": {
      const match = Object.hasOwn(input, "match") ? input.match : "exact";
      if (match !== "exact" && match !== "insensitive") invalid();
      return { kind, match, name: modelNameKey(text(name), match) };
    }
    case "inbound":
    case "outbound":
      if (targetKind !== "subject" && targetKind !== "revision") invalid();
      return { kind, targetKind, id: identifier(id, targetKind === "revision") };
    default:
      invalid();
  }
}

// A format/version and query checksum, not an authorization token.
function cursorFor(binding: string, sequence: number, ordinal: number): string {
  return ["v1", sequence, ordinal, canonicalDigest([binding, sequence, ordinal])].join(".");
}

export function prepareDiscovery(value: unknown): DiscoveryPlan {
  if (!value || typeof value !== "object" || isProxy(value) || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) invalid();
  const input: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !descriptor?.enumerable || !("value" in descriptor)) invalid();
    input[key] = descriptor.value;
  }
  const query = criteria(input);
  const point = query.kind === "head" || query.kind === "revision";
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(query, key) && (point || (key !== "cursor" && key !== "limit"))) invalid();
  }
  const limit = point ? 1 : Object.hasOwn(input, "limit") ? input.limit : DEFAULT_DISCOVERY_PAGE;
  if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DISCOVERY_PAGE) invalid();
  const binding = canonicalDigest(query);
  let sequence = 0;
  let ordinal = 0;
  if (Object.hasOwn(input, "cursor")) {
    const { cursor } = input;
    if (typeof cursor !== "string" || cursor.length > 128) invalid();
    const parts = cursor.split(".");
    sequence = Number(parts[1]);
    ordinal = Number(parts[2]);
    const links = query.kind === "inbound" || query.kind === "outbound";
    if (!Number.isSafeInteger(sequence) || sequence < 1 || !Number.isSafeInteger(ordinal)
      || (links ? ordinal < 1 : ordinal !== 0) || cursor !== cursorFor(binding, sequence, ordinal)) invalid();
  }
  return { query, limit, binding, after: { sequence, ordinal } };
}

/** Each adapter supplies up to limit + 1 rows ordered by sequence, then ordinal. */
export function discoveryPage<T extends { readonly sequence: number; readonly ordinal?: number }>(
  plan: DiscoveryPlan, rows: readonly T[], index: DiscoveryIndex,
): DiscoveryPage<T> {
  const items = rows.slice(0, plan.limit);
  const last = items[items.length - 1];
  const nextCursor = rows.length > plan.limit ? cursorFor(plan.binding, last.sequence, last.ordinal ?? 0) : null;
  return { items, nextCursor, index: { ...index } };
}

export interface DiscoveryProjection {
  readonly names: Readonly<Record<NameMatch, readonly string[]>>;
  readonly links: readonly DiscoveryLink[];
}

/**
 * The string entries of a model's name and alternativeNames, in record order.
 * The structural store accepts partial records (canonical validation belongs to
 * the write and archive services), so an absent or non-string name and a missing,
 * non-array or mixed alternativeNames contribute nothing: no name is invented.
 */
function modelNames(record: StoredRevision["record"]): string[] {
  if (record.recordType !== "model") return [];
  const { name, alternativeNames } = record as { readonly name?: unknown; readonly alternativeNames?: unknown };
  const entries = Array.isArray(alternativeNames) ? [name, ...alternativeNames] : [name];
  return entries.filter((entry): entry is string => typeof entry === "string");
}

/** Only names describe heads. Edges belong to the exact revision that recorded them. */
export function projectDiscovery(row: StoredRevision): DiscoveryProjection {
  const { sequence, subjectId, revisionId, record } = row;
  // The structural append port can store JSON scalars, including null.
  // Only an object can supply canonical name or reference fields.
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    return { names: { exact: [], insensitive: [] }, links: [] };
  }
  const names = modelNames(record);
  const keys = (match: NameMatch) => [...new Set(names.map(name => modelNameKey(name, match)))];
  return {
    names: { exact: keys("exact"), insensitive: keys("insensitive") },
    links: recordReferences(record).map(({ field, kind, id }, i) => ({
      sequence, ordinal: i + 1, subjectId, revisionId, field, kind, id,
    })),
  };
}

/** Grant-free read inside a snapshot. Never substitute a full scan on older stores. */
export async function discover(reader: StoreReader, query: DiscoveryQuery): Promise<DiscoveryResult> {
  if (!reader.discover) throw new PersistenceError("unavailable", "Discovery is unavailable on this store");
  return reader.discover(query);
}
