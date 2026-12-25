import { SHA256_HEX_PATTERN, type DiscoveryIndex, type DiscoveryLink, type DiscoveryResult, type NameMatch, type StoredRevision } from "../contracts.js";
import { discoveryPage, projectDiscovery, type DiscoveryPlan } from "../discovery.js";
import { canonicalDigest, canonicalize } from "../jcs.js";
import { decodeRevision, insertAll, REVISION_COLUMNS, toInteger, type RevisionColumns } from "./rows.js";
import { integrity, type Session } from "./sql.js";

const INSERT_NAMES = `INSERT INTO tessera_names (mode, name_key, sequence, subject_key)
SELECT mode, name_key, sequence, subject_key FROM json_to_recordset($1::text::json)
AS n (mode text, name_key text, sequence bigint, subject_key text)`;
const INSERT_LINKS = `INSERT INTO tessera_links (sequence, ordinal, field, target_kind, target_key)
SELECT sequence, ordinal, field, target_kind, target_key FROM json_to_recordset($1::text::json)
AS l (sequence bigint, ordinal bigint, field text, target_kind text, target_key text)`;

function mismatch(): never {
  throw integrity("the discovery index does not match its stored record");
}

function checked(columns: RevisionColumns): StoredRevision {
  const row = decodeRevision(columns);
  if (typeof row.subjectId !== "string" || canonicalDigest(row.subjectId) !== columns.subject_key) mismatch();
  return row;
}

// Only decimal sequences and fixed hex digests are passed as array elements.
// A single text parameter works with both pg and PGlite.
const arrayParam = (values: readonly (string | number)[]) => `{${values.join(",")}}`;

/** The index format this code writes. Migration v2 requires every stored revision to declare it. */
export const INDEX_VERSION = 2;

const BATCH = 100;

/** Replay the same projection for an upgrade, an archive import or ordinary writes.
 * The final occurrence per subject replaces its names, including across batches.
 * Type and history indexes follow the v1 head upsert and revision insert directly.
 */
export async function indexRevisions(session: Session, rows: readonly RevisionColumns[]): Promise<void> {
  for (let start = 0; start < rows.length; start += BATCH) {
    const batch = rows.slice(start, start + BATCH);
    const names = new Map<string, object[]>();
    const links = [];
    for (const columns of batch) {
      const row = checked(columns);
      const { subject_key } = columns;
      const projection = projectDiscovery(row);
      names.set(subject_key, (["exact", "insensitive"] as const).flatMap(mode =>
        projection.names[mode].map(name => ({
          mode, name_key: canonicalDigest(name), sequence: row.sequence, subject_key,
        }))));
      for (const { sequence, ordinal, field, kind, id } of projection.links) {
        links.push({ sequence, ordinal, field, target_kind: kind, target_key: canonicalDigest(id) });
      }
    }
    await session.query("DELETE FROM tessera_names WHERE subject_key = ANY($1::text[])",
      [arrayParam([...names.keys()])]);
    await insertAll(session, INSERT_NAMES, [...names.values()].flat());
    await insertAll(session, INSERT_LINKS, links);
  }
  const last = rows.at(-1);
  if (last) {
    const updated = await session.query(
      `UPDATE tessera_discovery SET indexed_through = $1, updated_at = $2
WHERE id = 1 AND indexed_through = $3 RETURNING id`,
      [last.sequence, new Date().toISOString(), toInteger(rows[0].sequence) - 1]);
    if (!updated.length) mismatch();
  }
}

export async function backfillDiscovery(session: Session): Promise<void> {
  let after = 0;
  for (;;) {
    const rows = await session.query<RevisionColumns>(
      `SELECT ${REVISION_COLUMNS} FROM tessera_revisions WHERE sequence > $1 ORDER BY sequence LIMIT $2`,
      [after, BATCH]);
    for (const row of rows) {
      if (toInteger(row.sequence) !== ++after) throw integrity("the sequence of revisions is not contiguous");
    }
    await indexRevisions(session, rows);
    if (rows.length < BATCH) return;
  }
}

/** Empties the derived tables and replays every stored revision. The caller holds the writer lock. */
export async function rebuildDiscovery(session: Session): Promise<void> {
  await session.query("DELETE FROM tessera_names");
  await session.query("DELETE FROM tessera_links");
  await session.query(`INSERT INTO tessera_discovery (id, updated_at, indexed_through) VALUES (1, NULL, 0)
ON CONFLICT (id) DO UPDATE SET updated_at = NULL, indexed_through = 0`);
  await backfillDiscovery(session);
}

interface Posting { sequence: unknown }
interface HeadPosting extends Posting {
  subject_key: string;
  subject_id: string;
  revision_id: string;
  record_type: string;
  latest: unknown;
}
interface LinkPosting extends Posting {
  ordinal: unknown;
  field: string;
  target_kind: string;
  target_key: string;
}

// The last revision of the head's subject comes from a one-step seek in
// tessera_history. It runs once per returned head, so at most a page of times.
const LATEST = "SELECT max(r.sequence) FROM tessera_revisions r WHERE r.subject_key";
const HEAD = `subject_key, subject_id, revision_id, record_type, sequence, (${LATEST} = h.subject_key) AS latest`;
const LINK = "sequence, ordinal, field, target_kind, target_key";

/** Seek first, then hydrate only the distinct source sequences on the page.
 * Do not join an unlimited set of postings to revisions before applying LIMIT.
 */
async function hydrate(session: Session, postings: readonly Posting[]): Promise<StoredRevision[]> {
  if (!postings.length) return [];
  const sequences = postings.map(p => toInteger(p.sequence));
  const rows = await session.query<RevisionColumns>(
    `SELECT ${REVISION_COLUMNS} FROM tessera_revisions WHERE sequence = ANY($1::bigint[])`,
    [arrayParam([...new Set(sequences)])]);
  const bySequence = new Map(rows.map(checked).map(row => [row.sequence, row]));
  return sequences.map(seq => bySequence.get(seq) ?? mismatch());
}

async function heads(session: Session, postings: readonly HeadPosting[]): Promise<StoredRevision[]> {
  const rows = await hydrate(session, postings);
  rows.forEach((row, i) => {
    const head = postings[i];
    if (canonicalize(row.subjectId) !== head.subject_id || canonicalDigest(row.subjectId) !== head.subject_key
      || row.revisionId !== head.revision_id || row.recordType !== head.record_type
      || toInteger(head.latest) !== row.sequence) mismatch();
  });
  return rows;
}

async function point(session: Session, target: "subject" | "revision", id: string): Promise<StoredRevision[]> {
  if (target === "revision") {
    const rows = await session.query<RevisionColumns>(
      `SELECT ${REVISION_COLUMNS} FROM tessera_revisions WHERE revision_id = $1`, [id]);
    return rows.map(checked);
  }
  const key = canonicalDigest(id);
  const postings = await session.query<HeadPosting>(
    `SELECT ${HEAD} FROM tessera_heads h WHERE subject_key = $1`, [key]);
  if (!postings.length) {
    // Only a subject without revisions may lack a head.
    const [{ latest }] = await session.query<{ latest: unknown }>(`SELECT (${LATEST} = $1) AS latest`, [key]);
    if (latest !== null) mismatch();
    return [];
  }
  if (postings[0].subject_id !== canonicalize(id)) mismatch();
  return heads(session, postings);
}

async function named(session: Session, mode: NameMatch, name: string, after: number, count: number) {
  const postings = await session.query<{ subject_key: string; sequence: unknown }>(
    `SELECT subject_key, sequence FROM tessera_names
WHERE mode = $1 AND name_key = $2 AND sequence > $3 ORDER BY sequence LIMIT $4`,
    [mode, canonicalDigest(name), after, count]);
  if (!postings.length) return [];
  if (postings.some(p => !SHA256_HEX_PATTERN.test(p.subject_key))) mismatch();
  const current = await session.query<HeadPosting>(
    `SELECT ${HEAD} FROM tessera_heads h WHERE subject_key = ANY($1::text[])`,
    [arrayParam(postings.map(p => p.subject_key))]);
  const byKey = new Map(current.map(head => [head.subject_key, head]));
  return heads(session, postings.map(p => {
    const head = byKey.get(p.subject_key);
    if (!head || toInteger(head.sequence) !== toInteger(p.sequence)) mismatch();
    return head;
  }));
}

/**
 * The index state, if it covers exactly the stored revisions. One statement reads
 * both, so the comparison holds in one snapshot; max() is one step from the end of
 * the primary key. A gap is an error for every query, never an incomplete page.
 */
async function currentIndex(session: Session): Promise<DiscoveryIndex> {
  const [state] = await session.query<{ updated_at: string | null; indexed_through: unknown; stored: unknown }>(
    `SELECT updated_at, indexed_through, (SELECT coalesce(max(sequence), 0) FROM tessera_revisions) AS stored
FROM tessera_discovery WHERE id = 1`);
  if (!state) mismatch();
  const { updated_at: updatedAt } = state;
  const indexedThrough = toInteger(state.indexed_through);
  if (indexedThrough !== toInteger(state.stored)) {
    throw integrity("the discovery index does not cover the stored revisions");
  }
  if (updatedAt !== null) {
    const time = new Date(updatedAt);
    if (Number.isNaN(time.getTime()) || time.toISOString() !== updatedAt) {
      throw integrity("the discovery index has no valid update time");
    }
  }
  return { updatedAt, indexedThrough };
}

/** The recorded link a posting stands for. */
function linkOf(posting: LinkPosting, link: DiscoveryLink | undefined): DiscoveryLink {
  if (!link || toInteger(posting.sequence) !== link.sequence || toInteger(posting.ordinal) !== link.ordinal
    || posting.field !== link.field || posting.target_kind !== link.kind
    || posting.target_key !== canonicalDigest(link.id)) mismatch();
  return link;
}

export async function discoverPostgres(session: Session, plan: DiscoveryPlan): Promise<DiscoveryResult> {
  const { query, after } = plan;
  const count = plan.limit + 1;
  const index = await currentIndex(session);

  switch (query.kind) {
    case "revision":
    case "head":
      return discoveryPage(plan, await point(session, query.kind === "head" ? "subject" : "revision", query.id), index);
    case "history": {
      const rows = await session.query<RevisionColumns>(
        `SELECT ${REVISION_COLUMNS} FROM tessera_revisions
WHERE subject_key = $1 AND sequence > $2 ORDER BY sequence LIMIT $3`,
        [canonicalDigest(query.id), after.sequence, count]);
      const records = rows.map(checked);
      if (records.some(row => row.subjectId !== query.id)) mismatch();
      return discoveryPage(plan, records, index);
    }
    case "type": {
      const postings = await session.query<HeadPosting>(
        `SELECT ${HEAD} FROM tessera_heads h
WHERE record_type = $1 AND sequence > $2 ORDER BY sequence LIMIT $3`,
        [query.recordType, after.sequence, count]);
      return discoveryPage(plan, await heads(session, postings), index);
    }
    case "name": {
      const mode = query.match ?? "exact";
      const records = await named(session, mode, query.name, after.sequence, count);
      if (records.some(row => !projectDiscovery(row).names[mode].includes(query.name))) mismatch();
      return discoveryPage(plan, records, index);
    }
    case "inbound": {
      const postings = await session.query<LinkPosting>(
        `SELECT ${LINK} FROM tessera_links
WHERE target_kind = $1 AND target_key = $2 AND (sequence, ordinal) > ($3, $4)
ORDER BY sequence, ordinal LIMIT $5`,
        [query.targetKind, canonicalDigest(query.id), after.sequence, after.ordinal, count]);
      const sources = await hydrate(session, postings);
      // Repeated references can span a page. Project each distinct source once.
      let previous: StoredRevision | undefined;
      let links: readonly DiscoveryLink[] = [];
      const items = postings.map((posting, i) => {
        const source = sources[i];
        if (previous !== source) links = projectDiscovery(source).links;
        previous = source;
        const link = linkOf(posting, links[toInteger(posting.ordinal) - 1]);
        if (link.id !== query.id) mismatch();
        return link;
      });
      return discoveryPage(plan, items, index);
    }
    case "outbound": {
      const [source] = await point(session, query.targetKind, query.id);
      if (!source || source.sequence < after.sequence) return discoveryPage<DiscoveryLink>(plan, [], index);
      const start = source.sequence === after.sequence ? after.ordinal : 0;
      const postings = await session.query<LinkPosting>(
        `SELECT ${LINK} FROM tessera_links
WHERE sequence = $1 AND ordinal > $2 ORDER BY ordinal LIMIT $3`,
        [source.sequence, start, count]);
      // The record says which links this page holds, so a missing posting shows, even when none is left.
      const expected = projectDiscovery(source).links.slice(start, start + count);
      if (postings.length !== expected.length) mismatch();
      return discoveryPage(plan, postings.map((posting, i) => linkOf(posting, expected[i])), index);
    }
  }
}
