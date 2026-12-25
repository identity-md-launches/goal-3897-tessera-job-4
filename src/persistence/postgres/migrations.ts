/**
 * Versioned schema of the PostgreSQL adapter. Never edit a released migration:
 * its checksum is recorded in every database it ran on. Add the next version.
 *
 * Plain DDL only. Rules live in TypeScript, so there are no triggers, functions,
 * procedures, rules or sequences, and the store stays replaceable.
 */
import type { Migration, SqlClient } from "../contracts.js";
import { sha256Hex } from "../jcs.js";
import { backfillDiscovery } from "./discovery.js";
import { inTransaction, integrity, READER, type Session } from "./sql.js";

/**
 * In `sql` every statement ends with ";" at the end of a line, and no other line
 * does: a prepared statement holds one command, so the text is split there.
 *
 * Records, receipts and events are RFC 8785 text, not jsonb, which would reorder
 * members and rewrite numbers. A subject id is opaque and of any length: it is
 * found by the digest in subject_key and stored as a JSON string in subject_id.
 */
export const MIGRATIONS: readonly Migration[] = Object.freeze([
  Object.freeze({
    version: 1,
    name: "records-ledger-history",
    sql: `CREATE TABLE tessera_lock (
  id integer PRIMARY KEY CHECK (id = 1)
);
INSERT INTO tessera_lock (id) VALUES (1);
CREATE TABLE tessera_revisions (
  sequence bigint PRIMARY KEY,
  revision_id text NOT NULL UNIQUE,
  subject_key text NOT NULL,
  record_type text NOT NULL,
  previous_revision_id text,
  operation_ref text NOT NULL,
  sha256 text NOT NULL,
  canonical text NOT NULL
);
CREATE TABLE tessera_heads (
  subject_key text PRIMARY KEY,
  subject_id text NOT NULL,
  record_type text NOT NULL,
  revision_id text NOT NULL REFERENCES tessera_revisions (revision_id),
  sequence bigint NOT NULL
);
CREATE TABLE tessera_operations (
  sequence bigint PRIMARY KEY,
  operation_ref text NOT NULL UNIQUE,
  canonical text NOT NULL
);
CREATE TABLE tessera_events (
  sequence bigint PRIMARY KEY,
  operation_ref text NOT NULL,
  canonical text NOT NULL
);
`,
  }),
  Object.freeze({
    version: 2,
    name: "discovery",
    sql: `LOCK TABLE tessera_lock IN EXCLUSIVE MODE;
CREATE INDEX tessera_history ON tessera_revisions (subject_key, sequence);
CREATE INDEX tessera_types ON tessera_heads (record_type, sequence);
CREATE TABLE tessera_names (
  mode text NOT NULL,
  name_key text NOT NULL,
  sequence bigint NOT NULL REFERENCES tessera_revisions (sequence),
  subject_key text NOT NULL,
  PRIMARY KEY (mode, name_key, sequence)
);
CREATE INDEX tessera_names_subject ON tessera_names (subject_key);
CREATE TABLE tessera_links (
  sequence bigint NOT NULL REFERENCES tessera_revisions (sequence),
  ordinal bigint NOT NULL,
  field text NOT NULL,
  target_kind text NOT NULL,
  target_key text NOT NULL,
  PRIMARY KEY (sequence, ordinal)
);
CREATE INDEX tessera_inbound ON tessera_links (target_kind, target_key, sequence, ordinal);
CREATE TABLE tessera_discovery (
  id integer PRIMARY KEY CHECK (id = 1),
  updated_at text,
  indexed_through bigint NOT NULL
);
INSERT INTO tessera_discovery VALUES (1, NULL, 0);
`,
  }),
]);

const HISTORY_EXISTS = "SELECT to_regclass('tessera_schema_migrations') IS NOT NULL AS present";
const CREATE_HISTORY = `CREATE TABLE tessera_schema_migrations (
  version integer PRIMARY KEY,
  name text NOT NULL,
  sha256 text NOT NULL
)`;

// Two processes may open an empty database at once, when there is no table to lock yet.
// The key is an arbitrary constant; the lock ends with the transaction.
const MIGRATOR: readonly string[] = Object.freeze([
  "SET TRANSACTION ISOLATION LEVEL READ COMMITTED",
  "SELECT pg_advisory_xact_lock(7310577383180198)",
]);

const statementsOf = (sql: string): string[] =>
  sql.split(/;[ \t]*(?:\r?\n|$)/).filter((statement) => statement.trim() !== "");

/** Checks what is recorded against the code and returns the first migration still to run. */
async function nextPending(session: Session, migrations: readonly Migration[]): Promise<Migration | undefined> {
  const [table] = await session.query<{ present: boolean }>(HISTORY_EXISTS);
  const applied = table.present
    ? await session.query<{ version: number; name: string; sha256: string }>(
      "SELECT version, name, sha256 FROM tessera_schema_migrations ORDER BY version")
    : [];
  applied.forEach((row, index) => {
    const known = migrations[index];
    if (known === undefined) throw integrity("the database schema is newer than this code");
    if (Number(row.version) !== known.version) throw integrity("the recorded migrations are not contiguous");
    if (row.name !== known.name || row.sha256 !== sha256Hex(known.sql)) {
      throw integrity(`migration ${known.version} differs from the one this database was built with`);
    }
  });
  return migrations[applied.length];
}

/**
 * Brings the schema up to date, each migration in its own transaction together with
 * its record, so a failure leaves the last complete version and opening again resumes.
 * With `migrate` false nothing is written and a pending migration is an error.
 */
export async function migrateSchema(
  client: SqlClient, migrations: readonly Migration[], migrate: boolean, retries: number,
): Promise<void> {
  if (!migrate) {
    const pending = await inTransaction(client, READER, retries, (session) => nextPending(session, migrations));
    if (pending !== undefined) throw integrity(`migration ${pending.version} has not been applied`);
    return;
  }
  let applied: boolean;
  do {
    applied = await inTransaction(client, MIGRATOR, retries, async (session) => {
      const next = await nextPending(session, migrations);
      if (next === undefined) return false;
      if (next === migrations[0]) {
        const [table] = await session.query<{ present: boolean }>(HISTORY_EXISTS);
        if (!table.present) await session.query(CREATE_HISTORY);
      }
      for (const statement of statementsOf(next.sql)) await session.query(statement);
      // Only the built-in discovery migration needs a data pass. Custom
      // migrations may use the same version number with unrelated DDL.
      const discovery = MIGRATIONS[1];
      if (next.version === discovery.version && next.name === discovery.name && next.sql === discovery.sql) {
        await backfillDiscovery(session);
      }
      await session.query("INSERT INTO tessera_schema_migrations (version, name, sha256) VALUES ($1, $2, $3)",
        [next.version, next.name, sha256Hex(next.sql)]);
      return true;
    });
  } while (applied);
}
