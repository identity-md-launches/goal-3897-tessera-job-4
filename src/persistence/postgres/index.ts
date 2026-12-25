/**
 * PostgreSQL implementation of the Store port (contracts.ts) over an injected
 * SqlClient. The structural rules are the memory store's, checked here in
 * TypeScript; the unique and foreign keys only back them up.
 *
 * Writers are serialized database-wide by a table lock taken before anything is
 * read. Readers use one REPEATABLE READ snapshot and never wait for a writer.
 */
import {
  MAX_PAGE,
  PersistenceError,
  SUBJECT_FIELDS,
  type Head,
  type HistoryEvent,
  type LedgerEntry,
  type OperationReceipt,
  type PostgresStoreOptions,
  type RecordType,
  type RevisionId,
  type RevisionRef,
  type Store,
  type StoredRevision,
  type StoreReader,
  type StoreTransaction,
} from "../contracts.js";
import { canonicalDigest, canonicalize, sha256Hex } from "../jcs.js";
import { prepareDiscovery } from "../discovery.js";
import { discoverPostgres, indexRevisions, INDEX_VERSION } from "./discovery.js";
import { decodeRevision, insertAll, parse, REVISION_COLUMNS, toInteger, type RevisionColumns } from "./rows.js";
import { migrateSchema, MIGRATIONS, rebuildDiscoveryIndex } from "./migrations.js";
import { inTransaction, integrity, READER, WRITER, type Session } from "./sql.js";

export { MIGRATIONS, rebuildDiscoveryIndex };

// ---------------------------------------------------------------------------
// Values in and out of SQL
// ---------------------------------------------------------------------------

/** PostgreSQL text holds any well-formed string without U+0000. */
const storable = (value: unknown): value is string =>
  typeof value === "string" && !/[\0\p{Surrogate}]/u.test(value);

/** The lookup key of a subject, or null for a string that no stored record can hold. */
const subjectKey = (subjectId: string): string | null =>
  typeof subjectId === "string" && !/\p{Surrogate}/u.test(subjectId) ? canonicalDigest(subjectId) : null;

/** Canonical text of a row to store and a private parsed copy, the only form that is checked. */
function encode<T>(row: T): { text: string; copy: T } {
  let text: string;
  try {
    text = canonicalize(row);
  } catch {
    throw integrity("stored data must be JSON");
  }
  const copy = JSON.parse(text) as T;
  if (copy === null || typeof copy !== "object" || Array.isArray(copy)) throw integrity("a row must be an object");
  return { text, copy };
}

// Row sets travel as one JSON text parameter: the statement text stays constant for any
// number of rows, and drivers differ in how they encode SQL arrays.
// index_version declares that this transaction also maintains the discovery index, as
// insertRevisions does. Code from before migration v2 does not name the column and is refused.
const INSERT_REVISIONS = `INSERT INTO tessera_revisions
  (sequence, revision_id, subject_key, record_type, previous_revision_id, operation_ref, sha256, canonical, index_version)
SELECT sequence, revision_id, subject_key, record_type, previous_revision_id, operation_ref, sha256, canonical, ${INDEX_VERSION}
FROM json_to_recordset($1::text::json) AS r (sequence bigint, revision_id text, subject_key text, record_type text,
  previous_revision_id text, operation_ref text, sha256 text, canonical text)`;
const UPSERT_HEADS = `INSERT INTO tessera_heads (subject_key, subject_id, record_type, revision_id, sequence)
SELECT subject_key, subject_id, record_type, revision_id, sequence
FROM json_to_recordset($1::text::json) AS r (subject_key text, subject_id text, record_type text, revision_id text, sequence bigint)
ON CONFLICT (subject_key) DO UPDATE SET subject_id = EXCLUDED.subject_id, record_type = EXCLUDED.record_type,
  revision_id = EXCLUDED.revision_id, sequence = EXCLUDED.sequence`;
const INSERT_EVENTS = `INSERT INTO tessera_events (sequence, operation_ref, canonical)
SELECT sequence, operation_ref, canonical
FROM json_to_recordset($1::text::json) AS r (sequence bigint, operation_ref text, canonical text)`;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const decodeOperation = (row: { sequence: unknown; canonical: string }): LedgerEntry =>
  ({ sequence: toInteger(row.sequence), ...parse<OperationReceipt>(row.canonical) });

function checkPage(after: number, limit: number): void {
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) {
    throw new PersistenceError("invalid-request", "page bounds are out of range");
  }
}

async function headsOf(session: Session, subjectIds: readonly string[]): Promise<Map<string, Head>> {
  const keys = new Map<string, string>();
  for (const id of subjectIds) {
    const key = subjectKey(id);
    if (key !== null) keys.set(id, key);
  }
  if (keys.size === 0) return new Map();
  const rows = await session.query<{ subject_key: string; subject_id: string; record_type: RecordType; revision_id: RevisionId; sequence: unknown }>(
    `SELECT subject_key, subject_id, record_type, revision_id, sequence FROM tessera_heads
WHERE subject_key IN (SELECT value FROM json_array_elements_text($1::text::json))`, [JSON.stringify([...keys.values()])]);
  const byKey = new Map(rows.map((row) => [row.subject_key, row]));
  const found = new Map<string, Head>();
  for (const [subjectId, key] of keys) {
    const row = byKey.get(key);
    if (row === undefined) continue;
    if (row.subject_id !== canonicalize(subjectId)) throw integrity("a stored head does not match its key");
    found.set(subjectId, { recordType: row.record_type, subjectId, revisionId: row.revision_id, sequence: toInteger(row.sequence) });
  }
  return found;
}

async function existing(session: Session, revisionIds: readonly unknown[]): Promise<Set<RevisionId>> {
  const ids = [...new Set(revisionIds.filter(storable))];
  if (ids.length === 0) return new Set();
  const rows = await session.query<{ revision_id: RevisionId }>(
    `SELECT revision_id FROM tessera_revisions
WHERE revision_id IN (SELECT value FROM json_array_elements_text($1::text::json))`, [JSON.stringify(ids)]);
  return new Set(rows.map((row) => row.revision_id));
}

/** The highest sequence per table, which is also its row count: sequences are contiguous from 1 and never deleted. */
const LAST = {
  revisions: "SELECT coalesce(max(sequence), 0) AS last FROM tessera_revisions",
  operations: "SELECT coalesce(max(sequence), 0) AS last FROM tessera_operations",
  events: "SELECT coalesce(max(sequence), 0) AS last FROM tessera_events",
} as const;

async function last(session: Session, table: keyof typeof LAST): Promise<number> {
  const [row] = await session.query<{ last: unknown }>(LAST[table]);
  return toInteger(row.last);
}

/** Runs one method body of a handle; see handleOf. */
type Run = <T>(body: (session: Session) => Promise<T>) => Promise<T>;

function readerOf(run: Run): StoreReader {
  return {
    discover: async (query) => {
      const plan = prepareDiscovery(query);
      return run((session) => discoverPostgres(session, plan));
    },
    counts: () => run(async (session) => {
      const [row] = await session.query<{ subjects: unknown }>("SELECT count(*) AS subjects FROM tessera_heads");
      return {
        revisions: await last(session, "revisions"), subjects: toInteger(row.subjects),
        operations: await last(session, "operations"), events: await last(session, "events"),
      };
    }),
    head: (subjectId) => run(async (session) => (await headsOf(session, [subjectId])).get(subjectId) ?? null),
    heads: (subjectIds) => {
      const ids = [...subjectIds];
      return run((session) => headsOf(session, ids));
    },
    revision: (revisionId) => run(async (session) => {
      if (!storable(revisionId)) return null;
      const [row] = await session.query<RevisionColumns>(
        `SELECT ${REVISION_COLUMNS} FROM tessera_revisions WHERE revision_id = $1`, [revisionId]);
      return row === undefined ? null : decodeRevision(row);
    }),
    existingRevisions: (revisionIds) => {
      const ids = [...revisionIds];
      return run((session) => existing(session, ids));
    },
    operation: (operationRef) => run(async (session) => {
      if (!storable(operationRef)) return null;
      const [row] = await session.query<{ sequence: unknown; canonical: string }>(
        "SELECT sequence, canonical FROM tessera_operations WHERE operation_ref = $1", [operationRef]);
      return row === undefined ? null : decodeOperation(row);
    }),
    listRevisions: (after, limit) => run(async (session) => {
      checkPage(after, limit);
      return (await session.query<RevisionColumns>(
        `SELECT ${REVISION_COLUMNS} FROM tessera_revisions WHERE sequence > $1 ORDER BY sequence LIMIT $2`, [after, limit]))
        .map(decodeRevision);
    }),
    listOperations: (after, limit) => run(async (session) => {
      checkPage(after, limit);
      return (await session.query<{ sequence: unknown; canonical: string }>(
        "SELECT sequence, canonical FROM tessera_operations WHERE sequence > $1 ORDER BY sequence LIMIT $2", [after, limit]))
        .map(decodeOperation);
    }),
    listEvents: (after, limit) => run(async (session) => {
      checkPage(after, limit);
      return (await session.query<{ canonical: string }>(
        "SELECT canonical FROM tessera_events WHERE sequence > $1 ORDER BY sequence LIMIT $2", [after, limit]))
        .map((row) => parse<HistoryEvent>(row.canonical));
    }),
  };
}

// ---------------------------------------------------------------------------
// Appends. encode* run before the first await, so a caller may change its objects
// as soon as the call returns.
// ---------------------------------------------------------------------------

function encodeRevision(row: StoredRevision) {
  const { copy } = encode(row);
  const { sequence, recordType, subjectId, revisionId, previousRevisionId, operationRef, sha256, record } = copy;
  if (!storable(revisionId) || !storable(operationRef) || previousRevisionId !== null && !storable(previousRevisionId)) {
    throw integrity("revision row has no ids");
  }
  // The subject is stored only inside the record, so the row has to agree with it.
  if (typeof recordType !== "string" || !Object.hasOwn(SUBJECT_FIELDS, recordType)
    || typeof subjectId !== "string" || record === null || typeof record !== "object" || record.recordType !== recordType
    || (record as unknown as Record<string, unknown>)[SUBJECT_FIELDS[recordType]] !== subjectId
    || Object.keys(copy).length !== 8) {
    throw integrity("revision row does not describe its record");
  }
  const canonical = canonicalize(record);
  if (sha256 !== sha256Hex(canonical)) throw integrity("revision digest does not match its record");
  return {
    sequence, revision_id: revisionId, subject_key: canonicalDigest(subjectId), subject_id: canonicalize(subjectId),
    record_type: recordType, previous_revision_id: previousRevisionId, operation_ref: operationRef, sha256, canonical,
  };
}

function encodeOperation(entry: LedgerEntry) {
  const { sequence, ...receipt } = encode(entry).copy;
  if (!storable(receipt.operationRef)) throw integrity("ledger row has no operation reference");
  if (!Array.isArray(receipt.revisions)) throw integrity("ledger row names no revisions");
  return {
    sequence, operationRef: receipt.operationRef, canonical: canonicalize(receipt),
    targets: receipt.revisions.map((ref: RevisionRef | null) => ref?.revisionId),
  };
}

function encodeEvent(event: HistoryEvent) {
  const { text, copy } = encode(event);
  if (!storable(copy.operationRef)) throw integrity("event has no operation reference");
  return { sequence: copy.sequence, operation_ref: copy.operationRef, canonical: text, target: copy.target?.revisionId };
}

async function requireNext(session: Session, table: keyof typeof LAST, rows: readonly { sequence: unknown }[]): Promise<void> {
  const next = await last(session, table) + 1;
  rows.forEach((row, index) => {
    if (row.sequence !== next + index) throw integrity(`the sequence of ${table} is not contiguous`);
  });
}

async function requireStored(session: Session, revisionIds: readonly unknown[]): Promise<void> {
  const stored = await existing(session, revisionIds);
  if (!revisionIds.every((id) => stored.has(id as RevisionId))) throw integrity("a row names a revision that is not stored");
}

async function insertRevisions(session: Session, rows: ReturnType<typeof encodeRevision>[]): Promise<void> {
  if (rows.length === 0) return;
  await requireNext(session, "revisions", rows);
  await insertAll(session, INSERT_REVISIONS, rows.map(({ subject_id: _, ...row }) => row));
  // One statement may touch a head only once: the subject's last row in the batch wins.
  const heads = new Map(rows.map(({ subject_key, subject_id, record_type, revision_id, sequence }) =>
    [subject_key, { subject_key, subject_id, record_type, revision_id, sequence }]));
  await insertAll(session, UPSERT_HEADS, [...heads.values()]);
  await indexRevisions(session, rows);
}

async function insertOperation(session: Session, row: ReturnType<typeof encodeOperation>): Promise<void> {
  await requireNext(session, "operations", [row]);
  await requireStored(session, row.targets);
  await session.query("INSERT INTO tessera_operations (sequence, operation_ref, canonical) VALUES ($1, $2, $3)",
    [row.sequence, row.operationRef, row.canonical]);
}

async function insertEvents(session: Session, rows: ReturnType<typeof encodeEvent>[]): Promise<void> {
  if (rows.length === 0) return;
  await requireNext(session, "events", rows);
  await requireStored(session, rows.map((row) => row.target));
  await insertAll(session, INSERT_EVENTS, rows.map(({ target: _, ...row }) => row));
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Runs fn with a handle on the session. Calls made on the handle at the same time
 * run one after another, so an append's checks and inserts are not interleaved with
 * another's. Calls fn did not wait for still finish before the transaction ends.
 */
async function withHandle<H, T>(session: Session, make: (run: Run, append: Append) => H, fn: (handle: H) => Promise<T>): Promise<T> {
  let open = true;
  let tail: Promise<unknown> = Promise.resolve();
  const assertUsable = (): void => {
    if (!open) throw new PersistenceError("unavailable", "the transaction has ended");
    session.check();
  };
  const enqueue: Run = (body) => {
    const result = tail.then(() => {
      session.check();
      return body(session);
    });
    tail = result.catch(() => undefined);
    return result;
  };
  const run: Run = async (body) => {
    assertUsable();
    return enqueue(body);
  };
  // A rejected append fails the transaction even when fn catches the error.
  const append: Append = async (encodeRows, insert) => {
    assertUsable();
    try {
      const rows = encodeRows();
      await enqueue((s) => insert(s, rows));
    } catch (error) {
      throw session.fail(error);
    }
  };
  try {
    return await fn(make(run, append));
  } finally {
    open = false;
    await tail;
  }
}
type Append = <R>(encodeRows: () => R, insert: (session: Session, rows: R) => Promise<void>) => Promise<void>;

const transactionOf = (run: Run, append: Append): StoreTransaction => Object.freeze({
  ...readerOf(run),
  appendRevisions: (rows: readonly StoredRevision[]) => append(() => Array.from(rows, encodeRevision), insertRevisions),
  appendOperation: (entry: LedgerEntry) => append(() => encodeOperation(entry), insertOperation),
  appendEvents: (events: readonly HistoryEvent[]) => append(() => Array.from(events, encodeEvent), insertEvents),
});

/** Checks the schema, applies pending migrations unless `migrate` is false, and returns the store. */
export async function openPostgresStore(options: PostgresStoreOptions): Promise<Store> {
  const { client, migrate = true, serializationRetries = 3, ownsClient = false } = options;
  if (!Number.isSafeInteger(serializationRetries) || serializationRetries < 0) {
    throw new RangeError("serializationRetries must be a non-negative integer");
  }
  await migrateSchema(client, MIGRATIONS, migrate, serializationRetries);

  const running = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;

  async function start<T>(opening: readonly string[], fn: (session: Session) => Promise<T>): Promise<T> {
    if (closing !== undefined) throw new PersistenceError("unavailable", "the store is closed");
    const work = inTransaction(client, opening, serializationRetries, fn);
    const settled = work.then(() => undefined, () => undefined);
    running.add(settled);
    try {
      return await work;
    } finally {
      running.delete(settled);
    }
  }

  return Object.freeze<Store>({
    kind: "postgres",
    read: (fn) => start(READER, (session) => withHandle(session, (run) => Object.freeze(readerOf(run)), fn)),
    transact: (fn) => start(WRITER, (session) => withHandle(session, transactionOf, fn)),
    /** Work that has started still finishes first. */
    close: () => closing ??= (async () => {
      await Promise.all(running);
      if (ownsClient) await client.close?.();
    })(),
  });
}
