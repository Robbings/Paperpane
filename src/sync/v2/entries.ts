import { mergeText, quiet, setFields, stable, textFields, type EntityMap, type MergeVersion } from '../merge';
import type { AutomergeApi } from './automerge';

// 同步文档的形状：根上一张平铺的表，每个键是一条记录里的一个位置。
// 不用嵌套对象，因为两台设备同时创建同一个嵌套对象时，Automerge 只会保留其中一个，
// 另一个里的字段整体看不见；平铺后，冲突只会落在同一个位置上。
//
//   r␟<记录>                 记录本身的标记
//   r␟<记录>␟title          一个字段（原子值）
//   r␟<记录>␟value␟markdown 一段完整的正文（按自然段处理并发修改）
//   r␟<记录>␟tagIds␟#"t-a"  集合里的一个成员
//   r␟<记录>␟messages␟@m1   按 id 排列的数组里的一项
//   a␟<数据库>␟<附件>        一份附件的说明（不含文件本身）

export const SEP = '\u241f';
const RECORD = 'r' + SEP, ASSET = 'a' + SEP;
// Automerge reads '/' in a key as a path step, so each path segment escapes it.
const esc = (s: string) => s.replace(/%/g, '%25').replace(/\//g, '%2F');
const unesc = (s: string) => s.replace(/%2F/g, '/').replace(/%25/g, '%');

/** One position in the flat document. */
export type Leaf =
  | { kind: 'object' }
  | { kind: 'ids' }
  | { kind: 'set' }
  | { kind: 'atom'; json: string }
  | { kind: 'text'; text: string };

const MARK = { object: '{}', ids: '[@]', set: '[#]' } as const;
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const byId = (v: unknown[]) => v.length > 0 && v.every((x) => plain(x) && typeof x.id === 'string') && new Set(v.map((x) => (x as any).id)).size === v.length;

function encodeValue(path: string, field: string, value: unknown, out: Map<string, Leaf>) {
  if (value === undefined) return;
  if (field.includes(SEP)) throw new Error('记录字段无效');
  if (field === 'position' && plain(value) && 'pageIndex' in value) {
    // Page, offset, zoom and rotation describe one visit. Never mix visits.
    out.set(path, { kind: 'atom', json: stable(value) });
  } else if (plain(value)) {
    out.set(path, { kind: 'object' });
    for (const [key, child] of Object.entries(value)) encodeValue(path + SEP + esc(key), key, child, out);
  } else if (Array.isArray(value) && setFields.has(field)) {
    out.set(path, { kind: 'set' });
    for (const member of value) out.set(path + SEP + '#' + esc(stable(member)), { kind: 'atom', json: stable(member) });
  } else if (Array.isArray(value) && byId(value)) {
    out.set(path, { kind: 'ids' });
    // A message's text and its citations belong together: each message is one value.
    for (const item of value as Record<string, unknown>[])
      if (field === 'messages') out.set(path + SEP + '@' + esc(String(item.id)), { kind: 'atom', json: stable(item) });
      else encodeValue(path + SEP + '@' + esc(String(item.id)), '', item, out);
  } else if (typeof value === 'string' && textFields.has(field)) {
    out.set(path, { kind: 'text', text: value });
  } else {
    out.set(path, { kind: 'atom', json: stable(value) });
  }
}

/** Every position of every record and asset description. */
export function encode(records: EntityMap, assets: { database: string; id: string }[]): Map<string, Leaf> {
  const out = new Map<string, Leaf>();
  for (const [key, row] of Object.entries(records)) encodeValue(RECORD + esc(key), '', row, out);
  for (const asset of assets) out.set(ASSET + esc(asset.database) + SEP + esc(asset.id), { kind: 'atom', json: stable(asset) });
  return out;
}

/** A document value as a leaf. Collaborative text arrives as a string; everything else is an ImmutableString. */
export function leafOf(A: AutomergeApi, value: unknown): Leaf | undefined {
  if (typeof value === 'string') return { kind: 'text', text: value };
  if (!A.isImmutableString(value)) return undefined;
  const s = value.toString();
  if (s.startsWith('=')) return { kind: 'atom', json: s.slice(1) };
  return s === MARK.object ? { kind: 'object' } : s === MARK.ids ? { kind: 'ids' } : s === MARK.set ? { kind: 'set' } : undefined;
}

export function stored(A: AutomergeApi, leaf: Leaf): unknown {
  return leaf.kind === 'text' ? leaf.text : new A.ImmutableString(leaf.kind === 'atom' ? '=' + leaf.json : MARK[leaf.kind]);
}

export const sameLeaf = (a?: Leaf, b?: Leaf) =>
  !!a && !!b && a.kind === b.kind && (a.kind === 'atom' ? a.json === (b as any).json : a.kind === 'text' ? a.text === (b as any).text : true);

export function read(A: AutomergeApi, doc: Record<string, unknown>): Map<string, Leaf> {
  const out = new Map<string, Leaf>();
  for (const key of Object.keys(doc)) {
    const leaf = leafOf(A, doc[key]);
    if (leaf) out.set(key, leaf);
  }
  return out;
}

/** Rebuilds records and asset descriptions. Positions whose container was removed are ignored. */
export function decode(leaves: Map<string, Leaf>): { records: EntityMap; assets: any[] } {
  const children = new Map<string, string[]>();
  for (const key of leaves.keys()) {
    const cut = key.lastIndexOf(SEP);
    const parent = key.slice(0, cut);
    (children.get(parent) ?? children.set(parent, []).get(parent)!).push(key);
  }
  const value = (path: string): unknown => {
    const leaf = leaves.get(path)!;
    const kids = (children.get(path) ?? []).filter((k) => leaves.has(k));
    switch (leaf.kind) {
      case 'atom':
        return JSON.parse(leaf.json);
      case 'text':
        return leaf.text;
      case 'set':
        return kids.filter((k) => k.slice(path.length + 1).startsWith('#')).map(value).sort((a, b) => (stable(a) < stable(b) ? -1 : 1));
      case 'ids':
        return kids
          .filter((k) => k.slice(path.length + 1).startsWith('@'))
          .map(value)
          .filter(plain)
          .sort((a: any, b: any) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')) || String(a.id).localeCompare(String(b.id)));
      case 'object': {
        return Object.fromEntries(kids.map(k => [unesc(k.slice(path.length + 1)), value(k)]));
      }
    }
  };
  const records: EntityMap = Object.create(null), assets: any[] = [];
  for (const key of leaves.keys()) {
    const cut = key.indexOf(SEP);
    if (key.startsWith(RECORD) && key.indexOf(SEP, RECORD.length) < 0) {
      const row = value(key);
      if (plain(row)) records[unesc(key.slice(RECORD.length))] = row;
    } else if (key.startsWith(ASSET) && cut === 1 && key.split(SEP).length === 3) {
      const meta = value(key);
      if (plain(meta)) assets.push(meta);
    }
  }
  return { records, assets };
}

/** The tombstone of a permanently deleted record. */
export const tombstoneKey = (record: string) => 'x' + SEP + esc(record);
/** Records with a tombstone in the document. */
export const tombstones = (keys: Iterable<string>) => [...keys].filter((k) => k.startsWith('x' + SEP)).map((k) => unesc(k.slice(2)));
/** Index only the records being deleted or revived. A large trash purge
 * must not scan the whole document once per tombstone. */
export function recordPositions(keys: Iterable<string>, records: string[]) {
  const byRecord = new Map(records.map(record => [record, [] as string[]]));
  if (!records.length) return byRecord;
  for (const key of keys) {
    if (!key.startsWith(RECORD)) continue;
    const end = key.indexOf(SEP, RECORD.length);
    const record = unesc(key.slice(RECORD.length, end < 0 ? undefined : end));
    byRecord.get(record)?.push(key);
  }
  return byRecord;
}

/** Where a position sits inside its record, in the path form saved versions use. */
export function locate(key: string): { entity: string; path: string[]; field: string } | undefined {
  if (!key.startsWith(RECORD)) return undefined;
  const [entity, ...path] = key.slice(RECORD.length).split(SEP).map(unesc);
  return { entity: entity!, path, field: [...path].reverse().find((p) => !p.startsWith('@') && !p.startsWith('#')) ?? '' };
}
const versionable = (key: string) => {
  const at = locate(key);
  return at && at.path.length > 0 && !at.path.at(-1)!.startsWith('#') && !quiet.has(at.field) ? at : undefined;
};

/**
 * Writes this device's state into the document. Positions are only touched where
 * they differ. Records missing here are left alone: deletions of whole records are
 * not synchronized, as before. `join` (first sync of a device that already had data
 * against an existing library) keeps the library's value where the two differ and
 * returns this device's value as a saved version instead.
 */
export function capture(A: AutomergeApi, d: Record<string, unknown>, local: Map<string, Leaf>, current: Map<string, Leaf>, join = false): MergeVersion[] {
  const versions: MergeVersion[] = [];
  const present = new Set([...local.keys()].filter((k) => k.startsWith(RECORD) && k.indexOf(SEP, RECORD.length) < 0));
  const recordOf = (key: string) => key.slice(0, key.indexOf(SEP, RECORD.length) < 0 ? key.length : key.indexOf(SEP, RECORD.length));
  const isQuiet = (key: string) => quiet.has(locate(key)?.field ?? '');
  // Bookkeeping fields (revision, updatedAt, …) are rewritten whenever a merge is saved
  // here. They travel only together with a real change to the same record; otherwise
  // two devices would keep sending each other fresh revision ids.
  const changed = new Set<string>();
  for (const [key, leaf] of local) if (!sameLeaf(current.get(key), leaf) && !isQuiet(key)) changed.add(recordOf(key));
  for (const key of current.keys()) if (key.startsWith(RECORD) && !local.has(key) && !isQuiet(key) && present.has(recordOf(key))) changed.add(recordOf(key));
  for (const [key, leaf] of local) {
    const now = current.get(key);
    if (!join && key.endsWith(SEP + 'lastReadAt') && !sameLeaf(now, leaf)) {
      d[key] = stored(A, leaf);
      const positionKey = recordOf(key) + SEP + 'position';
      const position = local.get(positionKey);
      if (position?.kind === 'atom') d[positionKey] = stored(A, position);
      continue;
    }
    if (sameLeaf(now, leaf)) continue;
    if (now && isQuiet(key) && !changed.has(recordOf(key)) && !key.endsWith(SEP + 'position')) continue;
    if (now && join) {
      const at = versionable(key);
      if (at && (leaf.kind === 'atom' || leaf.kind === 'text')) versions.push({ entity: at.entity, path: at.path, value: leaf.kind === 'atom' ? JSON.parse(leaf.json) : leaf.text });
      continue;
    }
    // A replacement is one register write. Character CRDT edits to the same
    // number or formula can otherwise manufacture text nobody ever wrote.
    d[key] = stored(A, leaf);
  }
  if (!join)
    for (const key of current.keys()) {
      if (local.has(key) || !key.startsWith(RECORD)) continue;
      if (present.has(recordOf(key)) && (!isQuiet(key) || changed.has(recordOf(key)))) delete d[key];
    }
  return versions;
}

/** Find the actual common ancestor, even when both writers published offline
 * and the first client to see the conflict is a third device. Only needed on
 * competing whole-text assignments. */
function commonText(A: AutomergeApi, doc: Record<string, unknown>, key: string, ops: string[]) {
  const changes = A.getChangesMetaSince(doc, []);
  const byHash = new Map(changes.map(change => [change.hash, change]));
  const paths = ops.map(op => {
    const [id, actor] = op.split('@');
    const write = changes.find(change => change.actor === actor && change.startOp <= Number(id) && Number(id) <= change.maxOp);
    const todo = [...(write?.deps ?? [])], visited = new Set<string>();
    while (todo.length) {
      const hash = todo.pop()!;
      if (visited.has(hash)) continue;
      visited.add(hash);
      todo.push(...(byHash.get(hash)?.deps ?? []));
    }
    return visited;
  });
  const common = new Set([...paths[0]!].filter(hash => paths.every(path => path.has(hash))));
  const tips = new Set(common);
  for (const hash of common) for (const parent of byHash.get(hash)?.deps ?? []) tips.delete(parent);
  if (!tips.size) return;
  const ancestor = A.view(doc, [...tips]);
  const text = ancestor[key];
  return typeof text === 'string' ? text : undefined;
}

/** Keep paragraphs intact, including numeric and formula replacements that
 * happen to share some unchanged digits. */
function separateParagraphs(base: string, left: string, right: string) {
  const span = (value: string) => {
    let start = 0, end = base.length, stop = value.length;
    while (start < end && start < stop && base[start] === value[start]) start++;
    while (end > start && stop > start && base[end - 1] === value[stop - 1]) { end--; stop--; }
    return { start, end };
  };
  const [a, b] = [span(left), span(right)].sort((x, y) => x.start - y.start);
  if (/\n\s*\n/.test(base.slice(a!.end, b!.start))) return mergeText(base, left, right);
}

/** Matching actor ids bind both registers to the same visit. Resolve the
 * timestamp first so merging clients agree even when page numbers shrink. */
function resolveVisit(A: AutomergeApi, doc: Record<string, unknown>, key: string, conflicts: Record<string, unknown>, resolved: Map<string, Leaf>) {
  const positionKey = key.slice(0, -'lastReadAt'.length) + 'position';
  const positions = A.getConflicts(doc, positionKey) ?? {};
  const visits = Object.entries(conflicts).map(([op, value]) => ({
    actor: op.split('@')[1], at: String(value),
  })).sort((a, b) => b.at.localeCompare(a.at) || String(b.actor).localeCompare(String(a.actor)));
  for (const { actor, at } of visits) {
    const position = Object.entries(positions).find(([op]) => op.split('@')[1] === actor);
    if (!at.startsWith('="') || !position || !String(position[1]).startsWith('={')) continue;
    resolved.set(key, { kind: 'atom', json: at.slice(1) });
    resolved.set(positionKey, { kind: 'atom', json: String(position[1]).slice(1) });
    return;
  }
}

/** Resolve a register once. Independent paragraphs combine, everything else
 * keeps the deterministic visible candidate plus both intact alternatives. */
export function settleConflicts(A: AutomergeApi, doc: Record<string, unknown>) {
  const versions: MergeVersion[] = [];
  const resolved = new Map<string, Leaf>();
  for (const key of Object.keys(doc)) {
    const conflicts = A.getConflicts(doc, key);
    if (!conflicts || Object.keys(conflicts).length < 2) continue;
    const shown = leafOf(A, doc[key]);
    if (!shown) continue;
    if (!resolved.has(key)) resolved.set(key, shown);
    if (key.endsWith(SEP + 'lastReadAt')) resolveVisit(A, doc, key, conflicts, resolved);
    const at = versionable(key);
    if (!at || decodeURIComponent(at.entity).includes('/meta/transfer-version:')) continue;
    const values = new Map<string, unknown>();
    for (const value of Object.values(conflicts)) {
      const leaf = typeof value === 'string' && shown.kind !== 'text' ? leafOf(A, new A.ImmutableString(value)) : leafOf(A, value);
      if (leaf?.kind !== 'atom' && leaf?.kind !== 'text') continue;
      const v = leaf.kind === 'atom' ? JSON.parse(leaf.json) : leaf.text;
      values.set(stable(v), v);
    }
    if (values.size < 2) continue;
    if (shown.kind === 'text' && values.size === 2) {
      const [a, b] = [...values.values()];
      const base = commonText(A, doc, key, Object.keys(conflicts));
      if (base !== undefined && typeof a === 'string' && typeof b === 'string') {
        const merged = separateParagraphs(base, a, b);
        if (merged !== undefined) {
          resolved.set(key, { kind: 'text', text: merged });
          continue;
        }
      }
    }
    for (const value of values.values()) versions.push({ entity: at.entity, path: at.path, value });
  }
  return { versions, resolved };
}
