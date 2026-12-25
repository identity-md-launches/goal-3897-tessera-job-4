/**
 * Persistence module contract (Job 3): the shared types, constants and module
 * API shapes that jcs, limits, authz, memory-store, postgres, operations and
 * export implement. Usage and behavior: docs/persistence/README.md.
 *
 * This file holds no I/O and no business logic beyond the small pure helpers
 * every module needs to agree on (subject identity, status of an error code).
 * Canonical record types come from Job 2 and are reused, never redefined.
 */
import type { CanonicalRecord, RecordType, RevisionId } from "../contracts/canonical/index.js";
import type { ValidationIssue } from "../contracts/index.js";

export type { CanonicalRecord, RecordType, RevisionId, ValidationIssue };

// ---------------------------------------------------------------------------
// JSON values and identifiers
// ---------------------------------------------------------------------------

/** A JSON value as RFC 8785 accepts it: finite numbers, well-formed strings, plain objects and arrays. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [name: string]: JsonValue };

/** Lowercase hex SHA-256 of bytes, 64 characters. */
export type Sha256Hex = string;
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Caller-supplied, opaque, case-sensitive idempotency key of one operation. */
export type OperationRef = string;
export const OPERATION_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Opaque actor identifier. No login, session or identity provider stands behind it yet. */
export type ActorId = string;
export const ACTOR_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;

/** Opaque identifier of one granted capability. Not a secret: it is copied into history as evidence. */
export type CapabilityId = string;
export const CAPABILITY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Caller-supplied reference to external evidence (URI or URN). Stored verbatim, never resolved. */
export type EvidenceRef = string;
export const EVIDENCE_REF_MAX_LENGTH = 512;
export const EVIDENCE_REF_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:[\x21-\x7e]+$/;

/**
 * The subject identity of a record: its type-specific id field (modelId, sourceId, changeId...).
 * One subject id names one subject across all record types, as in Job 2's record sets.
 * An artifactId is opaque text of any content and length up to the record limits
 * ("__proto__", U+0000 and another type's id included), so never use a subject id
 * as a plain-object key without Object.hasOwn, or as a raw SQL value or index key.
 */
export type SubjectId = string;

/** The property holding each record type's subject id. Mirrors Job 2's record-set rules. */
export const SUBJECT_FIELDS = Object.freeze({
  "model": "modelId",
  "model-version": "modelVersionId",
  "artifact": "artifactId",
  "source": "sourceId",
  "release-assertion": "releaseAssertionId",
  "lineage-assertion": "lineageAssertionId",
  "package-manifest": "manifestId",
  "completeness-assessment": "assessmentId",
  "occurrence": "occurrenceId",
  "transformation": "transformationId",
  "change": "changeId",
} as const satisfies Record<RecordType, string>);

/** A record's subject id. The record must already be valid. */
export function subjectIdOf(record: CanonicalRecord): SubjectId {
  return (record as unknown as Record<string, string>)[SUBJECT_FIELDS[record.recordType]];
}

/** A record's predecessor revision, or null. A Change Record has none and cannot be revised. */
export function previousRevisionOf(record: CanonicalRecord): RevisionId | null {
  return record.recordType === "change" ? null : record.previousRevisionId ?? null;
}

/** Wall-clock source: ISO 8601 UTC with milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`. Injected for tests. */
export type Clock = () => string;
export const ISO_INSTANT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

// ---------------------------------------------------------------------------
// Outcomes and errors
// ---------------------------------------------------------------------------

/**
 * Every result an operation can report. Only successful writes create ledger entries.
 * A pending or timed-out call may still finish and commit.
 * - succeeded:   committed atomically; replays return the stored receipt.
 * - pending:     the same reference and request is executing now in this process.
 * - partial:     an integrity check found an operation whose effects are incomplete.
 * - conflict:    stale expected head, existing revision, reused reference, non-empty import target.
 * - timeout:     the deadline passed before the store confirmed; the outcome is unknown until status().
 * - denied:      authorization refused; nothing was read beyond the request.
 * - unavailable: the store could not be reached, was closed or kept failing to serialize.
 * - invalid:     the request failed shape, record validation or a resource limit, before any write.
 * - failed:      an unexpected error inside the transaction, which was rolled back.
 */
export const OPERATION_STATUSES = Object.freeze([
  "succeeded", "pending", "partial", "conflict", "timeout", "denied", "unavailable", "invalid", "failed",
] as const);
export type OperationStatus = typeof OPERATION_STATUSES[number];

/** Machine-readable reason of every non-success. Each maps to exactly one status. */
export const ERROR_STATUS = Object.freeze({
  "invalid-request": "invalid",
  "invalid-record": "invalid",
  "limit-exceeded": "invalid",
  "archive-invalid": "invalid",
  "denied": "denied",
  "stale-revision": "conflict",
  "revision-exists": "conflict",
  "operation-ref-reused": "conflict",
  "store-not-empty": "conflict",
  "in-progress": "pending",
  "incomplete": "partial",
  "timeout": "timeout",
  "unavailable": "unavailable",
  "integrity": "failed",
  "internal": "failed",
} as const satisfies Record<string, Exclude<OperationStatus, "succeeded">>);
export type ErrorCode = keyof typeof ERROR_STATUS;

export function statusOfError(code: ErrorCode): Exclude<OperationStatus, "succeeded"> {
  return ERROR_STATUS[code];
}

/** Which limit a `limit-exceeded` error names. */
export type LimitName = "maxRequestBytes" | "maxRecordsPerOperation" | "maxRecordBytes" | "maxDepth";

/** A JSON-safe description of a failure. Never holds record content, secrets or stack traces. */
export interface ErrorInfo {
  readonly code: ErrorCode;
  readonly message: string;
  /** Validation issues, the limit and its measured value, the stale subject, and similar facts. */
  readonly details?: { readonly [name: string]: JsonValue };
}

/** Thrown by stores, jcs, limits and archive readers. Operations convert it to a result and never throw. */
export class PersistenceError extends Error {
  override readonly name = "PersistenceError";
  readonly status: Exclude<OperationStatus, "succeeded">;

  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: { readonly [name: string]: JsonValue },
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.status = statusOfError(code);
  }

  toInfo(): ErrorInfo {
    return this.details === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, details: this.details };
  }
}

// ---------------------------------------------------------------------------
// Resource limits
// ---------------------------------------------------------------------------

/**
 * Configurable limits, all positive safe integers. Sizes are UTF-8 bytes of the
 * RFC 8785 form. Every limit is checked before work that grows with the input.
 */
export interface Limits {
  /** Whole write request. */
  readonly maxRequestBytes: number;
  /** Records in one write request; also bounds expectedHeads entries. */
  readonly maxRecordsPerOperation: number;
  /** One record as stored. */
  readonly maxRecordBytes: number;
  /** Nesting depth of arrays and objects; the top-level value has depth 1. */
  readonly maxDepth: number;
}

/** Room for the fixed-size members a stored row adds to the request data it repeats. */
export const ARCHIVE_LINE_OVERHEAD = 4096;

/**
 * The longest archive line, in UTF-8 bytes without its newline, that import parses.
 * A ledger line repeats less than its request; a revision line holds the record and,
 * once more, its subject id. So every row written under these limits fits.
 */
export function maxArchiveLineBytes(limits: Limits): number {
  return Math.max(limits.maxRequestBytes, 2 * limits.maxRecordBytes) + ARCHIVE_LINE_OVERHEAD;
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export interface Actor {
  readonly id: ActorId;
}

export const CAPABILITY_ACTIONS = Object.freeze([
  "records.create", "records.revise", "archive.export", "archive.import",
] as const);
export type CapabilityAction = typeof CAPABILITY_ACTIONS[number];

/** Most entries in a capability's `subjects`; a longer list is malformed. Bounds the work of a decision. */
export const MAX_CAPABILITY_SUBJECTS = 10_000;

/**
 * A scoped grant held by exactly one actor. The default authorizer requires
 * the original configured object with its grant fields unchanged.
 */
export interface Capability {
  readonly id: CapabilityId;
  readonly actorId: ActorId;
  /** Nonempty, no duplicates. */
  readonly actions: readonly CapabilityAction[];
  /** "*" or a nonempty list of record types the actions may touch. */
  readonly recordTypes: "*" | readonly RecordType[];
  /** Optional allow-list of 1..MAX_CAPABILITY_SUBJECTS subjects; absent means any subject of an allowed type. */
  readonly subjects?: readonly SubjectId[];
  /** Inclusive start and exclusive end of validity, ISO instants. */
  readonly notBefore?: string;
  readonly expiresAt?: string;
}

/** The configured grant list. Held in host configuration, never in the store or an archive. */
export type Grants = readonly Capability[];

export interface AuthzTarget {
  readonly recordType: RecordType;
  readonly subjectId: SubjectId;
}

/** Inputs are `unknown` on purpose: a missing or malformed actor or capability is denied, not thrown. */
export interface AuthzRequest {
  readonly actor: unknown;
  readonly capability: unknown;
  readonly action: CapabilityAction;
  /** Empty for archive actions; every record target otherwise. */
  readonly targets: readonly AuthzTarget[];
  /** Evaluation instant from the Clock. */
  readonly at: string;
}

export const DENY_REASONS = Object.freeze([
  "no-actor", "no-capability", "malformed", "unknown-capability", "actor-mismatch",
  "action-not-granted", "type-out-of-scope", "subject-out-of-scope", "not-yet-valid", "expired",
] as const);
export type DenyReason = typeof DENY_REASONS[number];

export type AuthzDecision =
  | { readonly allowed: true; readonly actorId: ActorId; readonly capabilityId: CapabilityId }
  | { readonly allowed: false; readonly reason: DenyReason; readonly message: string };

export interface Authorizer {
  /** Pure and synchronous. Denies by default: only an exact grant match allows. */
  authorize(request: AuthzRequest): AuthzDecision;
}

// ---------------------------------------------------------------------------
// Operations: requests, receipts, results
// ---------------------------------------------------------------------------

export const OPERATION_TYPES = Object.freeze(["records.create", "records.revise"] as const);
export type OperationType = typeof OPERATION_TYPES[number];

/** The action each operation type needs. */
export const OPERATION_ACTION = Object.freeze({
  "records.create": "records.create",
  "records.revise": "records.revise",
} as const satisfies Record<OperationType, CapabilityAction>);

/**
 * One atomic write. `expectedHeads` names exactly the subjects in `records`:
 * null for a subject that must not exist yet, else its current head revision.
 */
export interface WriteRequest {
  readonly operationRef: OperationRef;
  readonly type: OperationType;
  /** 1..maxRecordsPerOperation records, at most one per subject, valid on their own. */
  readonly records: readonly CanonicalRecord[];
  readonly expectedHeads: { readonly [subject: SubjectId]: RevisionId | null };
  /** Absent and null are the same request. */
  readonly evidenceRef?: EvidenceRef | null;
}

export interface WriteOptions {
  /** Overrides the service's timeoutMs for this call. */
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface RevisionRef {
  readonly recordType: RecordType;
  readonly subjectId: SubjectId;
  readonly revisionId: RevisionId;
  readonly previousRevisionId: RevisionId | null;
}

/** What a succeeded operation stored, returned verbatim on replay. JSON-safe. */
export interface OperationReceipt {
  readonly operationRef: OperationRef;
  readonly type: OperationType;
  readonly actorId: ActorId;
  readonly capabilityId: CapabilityId;
  /** sha256Hex(canonicalize({ actorId, request })) over the normalized request. */
  readonly requestDigest: Sha256Hex;
  readonly committedAt: string;
  /** In request order. */
  readonly revisions: readonly RevisionRef[];
  /** Inclusive sequence range of the history events this operation appended. */
  readonly events: { readonly first: number; readonly last: number };
}

export type OperationResult =
  | { readonly status: "succeeded"; readonly operationRef: OperationRef; readonly replayed: boolean; readonly receipt: OperationReceipt }
  | {
    readonly status: Exclude<OperationStatus, "succeeded">;
    /** null when the request carried no valid reference. */
    readonly operationRef: OperationRef | null;
    readonly error: ErrorInfo;
  };

/** What status(ref) knows about a reference. */
export type OperationLookup =
  | { readonly status: "succeeded"; readonly receipt: OperationReceipt }
  | { readonly status: "pending" }
  | { readonly status: "partial"; readonly error: ErrorInfo }
  | { readonly status: "unknown" };

// ---------------------------------------------------------------------------
// Store port: revisions, ledger and ordered history behind serialized transactions
// ---------------------------------------------------------------------------

/** One stored record revision. `sequence` is 1..n, contiguous, in commit order. */
export interface StoredRevision {
  readonly sequence: number;
  readonly recordType: RecordType;
  readonly subjectId: SubjectId;
  readonly revisionId: RevisionId;
  /** previousRevisionOf(record): the subject's head just before this row, or null for its first. */
  readonly previousRevisionId: RevisionId | null;
  readonly operationRef: OperationRef;
  /** sha256Hex of canonicalize(record). */
  readonly sha256: Sha256Hex;
  readonly record: CanonicalRecord;
}

/** The current revision of a subject: the subject's revision with the highest sequence. */
export interface Head {
  readonly recordType: RecordType;
  readonly subjectId: SubjectId;
  readonly revisionId: RevisionId;
  readonly sequence: number;
}

/** One ledger row: the stored receipt of a succeeded operation. `sequence` is 1..n, contiguous. */
export interface LedgerEntry extends OperationReceipt {
  readonly sequence: number;
}

export const HISTORY_EVENT_TYPES = Object.freeze(["record.created", "record.revised"] as const);
export type HistoryEventType = typeof HISTORY_EVENT_TYPES[number];

export const HISTORY_EVENT_TYPE = Object.freeze({
  "records.create": "record.created",
  "records.revise": "record.revised",
} as const satisfies Record<OperationType, HistoryEventType>);

/**
 * One append-only history event per state change (one per stored revision).
 * Holds identifiers only: no record content, no capability body, no secret.
 */
export interface HistoryEvent {
  /** 1..n, contiguous, in commit order. */
  readonly sequence: number;
  readonly operationRef: OperationRef;
  readonly actorId: ActorId;
  readonly capabilityId: CapabilityId;
  readonly type: HistoryEventType;
  readonly target: RevisionRef;
  /** The operation's committedAt. */
  readonly at: string;
  /** Only state changes are recorded, so this is always "succeeded" in v1. */
  readonly outcome: "succeeded";
  readonly evidenceRef: EvidenceRef | null;
}

export interface StoreCounts {
  readonly revisions: number;
  readonly subjects: number;
  readonly operations: number;
  readonly events: number;
}

/** Page sizes for list* are 1..MAX_PAGE. */
export const MAX_PAGE = 10_000;

// Public discovery uses smaller pages than bulk archive operations.
export const DEFAULT_DISCOVERY_PAGE = 25;
export const MAX_DISCOVERY_PAGE = 100;

export interface DiscoveryIndex {
  readonly updatedAt: string | null;
  readonly indexedThrough: number;
}

export interface DiscoveryPageOptions {
  readonly limit?: number;
  readonly cursor?: string;
}

export type DiscoveryTarget = "subject" | "revision";
export type NameMatch = "exact" | "insensitive";

export type DiscoveryQuery =
  | { readonly kind: "head" | "revision"; readonly id: string }
  | ({ readonly kind: "history"; readonly id: SubjectId } & DiscoveryPageOptions)
  | ({ readonly kind: "type"; readonly recordType: RecordType } & DiscoveryPageOptions)
  | ({ readonly kind: "name"; readonly name: string; readonly match?: NameMatch } & DiscoveryPageOptions)
  | ({
    readonly kind: "inbound" | "outbound";
    readonly targetKind: DiscoveryTarget;
    readonly id: string;
  } & DiscoveryPageOptions);

/** An edge names its immutable source and the literal target. No resolution is implied. */
export interface DiscoveryLink {
  readonly sequence: number;
  /** One-based position in recordReferences(source.record). */
  readonly ordinal: number;
  readonly subjectId: SubjectId;
  readonly revisionId: RevisionId;
  readonly field: string;
  readonly kind: DiscoveryTarget;
  readonly id: string;
}

export interface DiscoveryPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly index: DiscoveryIndex;
}

/** Point lookups also return a page, with zero or one item and no continuation. */
export type DiscoveryResult = DiscoveryPage<StoredRevision> | DiscoveryPage<DiscoveryLink>;

export interface MemoryStoreOptions {
  /** For an archive snapshot, label the initial load with its last operation's committedAt. */
  readonly sourceWatermark?: string;
}

/** A consistent snapshot: every call sees the same committed state. */
export interface StoreReader {
  /** Optional for legacy adapters. Inbound includes historical sources, outbound subject uses its head. */
  discover?(query: DiscoveryQuery): Promise<DiscoveryResult>;
  counts(): Promise<StoreCounts>;
  head(subjectId: SubjectId): Promise<Head | null>;
  /** Only subjects that have a head appear in the map. */
  heads(subjectIds: readonly SubjectId[]): Promise<ReadonlyMap<SubjectId, Head>>;
  revision(revisionId: RevisionId): Promise<StoredRevision | null>;
  /** The subset of the given ids that are stored. */
  existingRevisions(revisionIds: readonly RevisionId[]): Promise<ReadonlySet<RevisionId>>;
  operation(operationRef: OperationRef): Promise<LedgerEntry | null>;
  /** Rows with sequence > after, ascending, at most `limit`. */
  listRevisions(after: number, limit: number): Promise<readonly StoredRevision[]>;
  listOperations(after: number, limit: number): Promise<readonly LedgerEntry[]>;
  listEvents(after: number, limit: number): Promise<readonly HistoryEvent[]>;
}

/**
 * The write side of one serialized transaction. Each append checks only
 * structure: sequences continue the stored ones without gaps, ids are unique,
 * events and ledger rows name stored revisions. A violation throws
 * PersistenceError("integrity") and the whole transaction rolls back.
 */
export interface StoreTransaction extends StoreReader {
  /** Appends rows in order and moves each subject's head to its row. Reads in this transaction see them. */
  appendRevisions(rows: readonly StoredRevision[]): Promise<void>;
  appendOperation(entry: LedgerEntry): Promise<void>;
  appendEvents(events: readonly HistoryEvent[]): Promise<void>;
}

export type StoreKind = "memory" | "postgres";

export interface Store {
  readonly kind: StoreKind;
  /** Runs fn against one consistent snapshot. Never blocks behind a writer longer than one transaction. */
  read<T>(fn: (snapshot: StoreReader) => Promise<T>): Promise<T>;
  /**
   * Runs fn in a transaction serialized against every other transact on the
   * same database. Commits only when fn resolves; any throw rolls back everything
   * fn appended and rethrows. Backend failures throw PersistenceError("unavailable").
   */
  transact<T>(fn: (tx: StoreTransaction) => Promise<T>): Promise<T>;
  /** Idempotent. Afterwards read and transact throw PersistenceError("unavailable"). */
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------
// PostgreSQL adapter port
// ---------------------------------------------------------------------------

/** The subset of a PostgreSQL client the adapter uses. PGlite satisfies it directly. */
export interface SqlQueryable {
  query<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: R[] }>;
}
export interface SqlClient extends SqlQueryable {
  /** BEGIN; fn; COMMIT, or ROLLBACK and rethrow when fn throws. */
  transaction<T>(fn: (tx: SqlQueryable) => Promise<T>): Promise<T>;
  close?(): Promise<void>;
}

export interface Migration {
  /** 1..n, contiguous. */
  readonly version: number;
  readonly name: string;
  /** Plain DDL: tables, keys, unique and check constraints, indexes. No triggers, functions or procedures. */
  readonly sql: string;
}

export interface PostgresStoreOptions {
  readonly client: SqlClient;
  /** Apply pending migrations on open (default true). When false, an outdated schema throws "integrity". */
  readonly migrate?: boolean;
  /** Retries of a transaction that failed with SQLSTATE 40001 or 40P01 before "unavailable" (default 3). */
  readonly serializationRetries?: number;
  /** Close the client when the store closes (default false). */
  readonly ownsClient?: boolean;
}

// ---------------------------------------------------------------------------
// Portable archive
// ---------------------------------------------------------------------------

export const ARCHIVE_FORMAT = "tessera-persistence-archive" as const;
export const ARCHIVE_VERSION = 1 as const;
/** Data files in manifest order. Each line is canonicalize(row) + "\n"; an empty table is an empty file. */
export const ARCHIVE_FILES = Object.freeze(["revisions.jsonl", "operations.jsonl", "events.jsonl"] as const);
export type ArchiveFileName = typeof ARCHIVE_FILES[number];
export const ARCHIVE_MANIFEST_FILE = "manifest.json" as const;

export interface ArchiveFileEntry {
  readonly name: ArchiveFileName;
  readonly lines: number;
  readonly bytes: number;
  readonly sha256: Sha256Hex;
}

/** manifest.json holds canonicalize(manifest) + "\n". It carries no timestamp, so exports of equal stores are equal. */
export interface ArchiveManifest {
  readonly format: typeof ARCHIVE_FORMAT;
  readonly version: typeof ARCHIVE_VERSION;
  readonly counts: StoreCounts;
  /** In ARCHIVE_FILES order. */
  readonly files: readonly ArchiveFileEntry[];
}

/** An archive held as exact bytes, UTF-8. Writing it to a directory and reading it back is lossless. */
export interface Archive {
  readonly manifest: string;
  readonly files: { readonly [name in ArchiveFileName]: string };
}

/** A verified, parsed archive. Produced without any database. */
export interface ArchiveContents {
  readonly manifest: ArchiveManifest;
  readonly revisions: readonly StoredRevision[];
  readonly operations: readonly LedgerEntry[];
  readonly events: readonly HistoryEvent[];
}

export type ArchiveResult =
  | { readonly status: "succeeded"; readonly archive: Archive; readonly manifest: ArchiveManifest }
  | { readonly status: Exclude<OperationStatus, "succeeded">; readonly error: ErrorInfo };

export type ImportResult =
  | { readonly status: "succeeded"; readonly counts: StoreCounts }
  | { readonly status: Exclude<OperationStatus, "succeeded">; readonly error: ErrorInfo };

// ---------------------------------------------------------------------------
// Module APIs. Each module's exports must satisfy its interface, e.g.
//   import * as jcs from "./jcs.js"; const _check: JcsApi = jcs;
// ---------------------------------------------------------------------------

/** jcs.ts */
export interface JcsApi {
  /** RFC 8785 text. Throws PersistenceError("invalid-request") for any non-JSON value. */
  canonicalize(value: unknown): string;
  /** UTF-8 bytes of canonicalize(value). */
  canonicalBytes(value: unknown): Uint8Array;
  /** Lowercase hex SHA-256 of a string's UTF-8 bytes or of raw bytes. */
  sha256Hex(data: string | Uint8Array): Sha256Hex;
  /** sha256Hex(canonicalize(value)). */
  canonicalDigest(value: unknown): Sha256Hex;
  /** Parse JSON text that must already be canonical; throws PersistenceError("archive-invalid") otherwise. */
  parseCanonical(text: string): JsonValue;
}

/** limits.ts */
export interface LimitsApi {
  readonly DEFAULT_LIMITS: Limits;
  /** Defaults overlaid with overrides; throws RangeError for a non-positive or unsafe integer or unknown key. */
  resolveLimits(overrides?: Partial<Limits>): Limits;
  /**
   * Exact UTF-8 byte length of canonicalize(value), computed by a walk that stops
   * as soon as the length passes `cap` (returning cap + 1) or depth passes maxDepth
   * (throwing "limit-exceeded" for maxDepth). Work is bounded by cap and maxDepth.
   */
  measureCanonicalBytes(value: unknown, cap: number, maxDepth: number): number;
  /** Throws PersistenceError("limit-exceeded") naming the first limit the request breaks, cheapest check first. */
  checkWriteRequest(request: unknown, limits: Limits): void;
  /** Throws "limit-exceeded" with maxRecordBytes when one record is too large. */
  checkRecordSize(record: unknown, limits: Limits): number;
}

/** authz.ts */
export interface AuthzApi {
  /** Validates grants and freezes private copies; throws TypeError for a malformed grant or duplicate id. */
  createAuthorizer(grants: Grants): Authorizer;
}

/** memory-store.ts */
export interface MemoryStoreApi {
  createMemoryStore(): Store;
}

/** postgres/index.ts */
export interface PostgresApi {
  readonly MIGRATIONS: readonly Migration[];
  /** Applies migrations as configured and returns the store. */
  openPostgresStore(options: PostgresStoreOptions): Promise<Store>;
}

export interface OperationsOptions {
  readonly store: Store;
  readonly authorizer: Authorizer;
  readonly limits?: Partial<Limits & { maxValidationRecords: number }>;
  /** Per transaction attempt, for reference collection and Job 2 cycle checks together. */
  readonly workLimit?: number;
  readonly clock?: Clock;
  /** Default deadline of one write, in ms (default 30000). */
  readonly timeoutMs?: number;
}

export interface OperationsService {
  /** Never throws: every outcome is an OperationResult. */
  write(actor: unknown, capability: unknown, request: unknown, options?: WriteOptions): Promise<OperationResult>;
  status(operationRef: OperationRef): Promise<OperationLookup>;
}

/** operations.ts */
export interface OperationsApi {
  createOperations(options: OperationsOptions): OperationsService;
  /** The normalized request digest stored in receipts. */
  requestDigest(actorId: ActorId, request: WriteRequest): Sha256Hex;
}

export interface ArchiveOptions {
  readonly store: Store;
  readonly authorizer: Authorizer;
  readonly limits?: Partial<Limits>;
  readonly clock?: Clock;
}

export interface ArchiveService {
  exportArchive(actor: unknown, capability: unknown): Promise<ArchiveResult>;
  /** Into an empty store only, in one transaction; never appends history of its own. */
  importArchive(actor: unknown, capability: unknown, archive: Archive): Promise<ImportResult>;
}

/** export.ts */
export interface ArchiveApi {
  createArchiveService(options: ArchiveOptions): ArchiveService;
  /** Checks the manifest, digests, line counts, canonical form and row integrity. No database. */
  readArchive(archive: Archive, limits?: Partial<Limits>): ArchiveContents;
  /** Writes manifest.json and the data files into an existing empty directory. */
  writeArchiveDir(dir: string, archive: Archive): Promise<void>;
  /** Reads exactly the four files back as strings; invalid UTF-8 throws "archive-invalid" and a BOM is kept. */
  readArchiveDir(dir: string): Promise<Archive>;
}
