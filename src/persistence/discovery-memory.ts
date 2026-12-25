import {
  type DiscoveryIndex, type DiscoveryLink, type DiscoveryQuery, type DiscoveryResult,
  type Head, type RecordType, type StoredRevision,
} from "./contracts.js";
import {
  discoveryPage, prepareDiscovery, projectDiscovery,
  type DiscoveryPosition, type DiscoveryProjection,
} from "./discovery.js";

type Posting = number | DiscoveryLink;

function append<K, T>(map: Map<K, T[]>, key: K, item: T): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

/** First key strictly greater than the cursor. Postings are appended in commit order. */
function seek(rows: readonly Posting[], after: DiscoveryPosition): number {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    const row = rows[mid];
    const sequence = typeof row === "number" ? row : row.sequence;
    const ordinal = typeof row === "number" ? 0 : row.ordinal;
    if (sequence < after.sequence || (sequence === after.sequence && ordinal <= after.ordinal)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function remove<K>(map: Map<K, number[]>, key: K, sequence: number): void {
  const list = map.get(key);
  if (!list) return;
  const at = seek(list, { sequence, ordinal: 0 }) - 1;
  if (list[at] === sequence) list.splice(at, 1);
  if (!list.length) map.delete(key);
}

// Only posting arrays mutate. The keys, projections and links they contain are private and immutable.
function copy<K, T>(map?: Map<K, T[]>): Map<K, T[]> {
  const result = new Map<K, T[]>();
  map?.forEach((items, key) => result.set(key, items.slice()));
  return result;
}

const modes = ["exact", "insensitive"] as const;

export function memoryIndex(base?: MemoryIndex): MemoryIndex {
  return {
    freshness: base?.freshness ?? { updatedAt: null, indexedThrough: 0 },
    history: copy<string, number>(base?.history),
    types: copy<RecordType, number>(base?.types),
    headNames: new Map<string, DiscoveryProjection["names"]>(base?.headNames),
    exact: copy<string, number>(base?.exact),
    insensitive: copy<string, number>(base?.insensitive),
    outbound: new Map<number, readonly DiscoveryLink[]>(base?.outbound),
    subject: copy<string, DiscoveryLink>(base?.subject),
    revision: copy<string, DiscoveryLink>(base?.revision),
  };
}

interface MemoryIndex {
  freshness: DiscoveryIndex;
  history: Map<string, number[]>;
  types: Map<RecordType, number[]>;
  headNames: Map<string, DiscoveryProjection["names"]>;
  exact: Map<string, number[]>;
  insensitive: Map<string, number[]>;
  outbound: Map<number, readonly DiscoveryLink[]>;
  subject: Map<string, DiscoveryLink[]>;
  revision: Map<string, DiscoveryLink[]>;
}

export function indexRevision(index: MemoryIndex, row: StoredRevision, previous: Head | undefined, at: string): void {
  const { subjectId, sequence, recordType } = row;
  const { names, links } = projectDiscovery(row);
  if (previous) {
    remove(index.types, previous.recordType, previous.sequence);
    const old = index.headNames.get(subjectId);
    if (old) {
      for (const mode of modes) for (const key of old[mode]) remove(index[mode], key, previous.sequence);
      index.headNames.delete(subjectId);
    }
  }
  append(index.history, subjectId, sequence);
  append(index.types, recordType, sequence);
  if (recordType === "model") {
    index.headNames.set(subjectId, names);
    for (const mode of modes) for (const key of names[mode]) append(index[mode], key, sequence);
  }
  if (links.length) {
    index.outbound.set(sequence, links);
    for (const link of links) append(index[link.kind], link.id, link);
  }
  index.freshness = { updatedAt: at, indexedThrough: sequence };
}

interface Snapshot {
  readonly discovery: MemoryIndex;
  readonly revisions: readonly string[];
  readonly heads: ReadonlyMap<string, Head>;
  readonly revisionIds: ReadonlyMap<string, number>;
}

export function discoverMemory(snapshot: Snapshot, input: DiscoveryQuery): DiscoveryResult {
  const plan = prepareDiscovery(input);
  const { query, after, limit } = plan;
  const { discovery: index, revisions, heads, revisionIds } = snapshot;
  function point(kind: "subject" | "revision", id: string): number | undefined {
    if (kind === "subject") return heads.get(id)?.sequence;
    const offset = revisionIds.get(id);
    return offset === undefined ? undefined : offset + 1;
  }
  function records(rows: readonly number[] = []) {
    const start = seek(rows, after);
    const page = rows.slice(start, start + limit + 1).map(seq => JSON.parse(revisions[seq - 1]) as StoredRevision);
    return discoveryPage(plan, page, index.freshness);
  }
  function links(rows: readonly DiscoveryLink[] = []) {
    const start = seek(rows, after);
    return discoveryPage(plan, rows.slice(start, start + limit + 1).map(link => ({ ...link })), index.freshness);
  }
  switch (query.kind) {
    case "head":
    case "revision": {
      const sequence = point(query.kind === "head" ? "subject" : "revision", query.id);
      return records(sequence === undefined ? [] : [sequence]);
    }
    case "history": return records(index.history.get(query.id));
    case "type": return records(index.types.get(query.recordType));
    case "name": return records(index[query.match ?? "exact"].get(query.name));
    case "inbound": return links(index[query.targetKind].get(query.id));
    case "outbound": {
      const sequence = point(query.targetKind, query.id);
      return links(sequence === undefined ? [] : index.outbound.get(sequence));
    }
  }
}
