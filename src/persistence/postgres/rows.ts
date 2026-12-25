import { SUBJECT_FIELDS, type CanonicalRecord, type RecordType, type RevisionId, type StoredRevision } from "../contracts.js";
import { sha256Hex } from "../jcs.js";
import { integrity, type Session } from "./sql.js";

/** bigint arrives as a number, a string or a bigint, depending on the driver. */
export function toInteger(value: unknown): number {
  const number = typeof value === "string" && /^\d+$/.test(value) || typeof value === "bigint" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 0) throw integrity("a stored number is out of range");
  return number;
}

export function parse<T>(text: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw integrity("a stored row is not JSON");
  }
}

/** Runs a row-set statement over parts bounded in rows and size, since an import appends a whole store at once. */
export async function insertAll(session: Session, sql: string, rows: readonly object[]): Promise<void> {
  let part: string[] = [];
  let size = 0;
  for (const row of rows) {
    const text = JSON.stringify(row);
    if (part.length > 0 && (part.length === 1_000 || size + text.length > 4_194_304)) {
      await session.query(sql, [`[${part.join(",")}]`]);
      part = [];
      size = 0;
    }
    part.push(text);
    size += text.length;
  }
  if (part.length > 0) await session.query(sql, [`[${part.join(",")}]`]);
}

export interface RevisionColumns {
  sequence: unknown;
  subject_key: string;
  revision_id: RevisionId;
  record_type: RecordType;
  previous_revision_id: RevisionId | null;
  operation_ref: string;
  sha256: string;
  canonical: string;
}
export const REVISION_COLUMNS = "sequence, subject_key, revision_id, record_type, previous_revision_id, operation_ref, sha256, canonical";

export function decodeRevision(row: RevisionColumns): StoredRevision {
  if (sha256Hex(row.canonical) !== row.sha256) throw integrity("a stored record does not match its digest");
  const recordType = row.record_type;
  const record = parse<CanonicalRecord>(row.canonical);
  if (!record || !Object.hasOwn(SUBJECT_FIELDS, recordType) || record.recordType !== recordType) {
    throw integrity("a stored record does not match its type");
  }
  return {
    sequence: toInteger(row.sequence),
    recordType,
    subjectId: (record as unknown as Record<string, string>)[SUBJECT_FIELDS[recordType]],
    revisionId: row.revision_id,
    previousRevisionId: row.previous_revision_id,
    operationRef: row.operation_ref,
    sha256: row.sha256,
    record,
  };
}
