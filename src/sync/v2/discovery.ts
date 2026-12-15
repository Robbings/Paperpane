import { responseBytes } from '../engine';
import { DavError, type WebDavClient } from '../webdav-client';

// 不靠列目录发现新文件。有的服务器（OpenList 挂 OneDrive）目录列表会长时间是旧的，
// 但按已知路径下载总是可靠的，所以：
//
//   changes/<sha256>.bin   每个文件开头写明写入者和它的上一个文件，同一写入者的文件连成一条链
//   heads/<写入者>.json     这个写入者最新的文件名，以及它知道的所有写入者
//   writers.json           写入者名单，新设备从这里开始找
//
// 读的时候：名单 → 各写入者的指针 → 顺着链往回下载，直到碰到已经合并过的文件。
// 名单和指针可能被并发写入覆盖掉一项，所以每个指针都带着已知写入者的名单互相补全，
// 写完还要读回来核对。能列目录的服务器照样列，结果取并集。

export const ROOT = 'paperpane/sync-v2';
export const CHANGES = ROOT + '/changes';
export const HEADS = ROOT + '/heads';
const REGISTRY = ROOT + '/writers.json';
export const NAME = /^[a-f0-9]{64}\.bin$/;
const WRITER = /^[a-f0-9]{32}$/;

export interface Header {
  /** Who wrote the file. Copies of one browser profile share it. */
  writer: string;
  /** The file this writer wrote just before, or null for its first. */
  prev: string | null;
  /** Optional full-document checkpoint. Older clients still follow prev. */
  covered?: string[];
}

const MAGIC = new TextEncoder().encode('PPV2\n');

/** A change file: magic, header length (4 bytes), header JSON, then the Automerge bytes. */
export function pack(header: Header, chunk: Uint8Array): Uint8Array {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(MAGIC.length + 4 + json.length + chunk.length);
  out.set(MAGIC, 0);
  new DataView(out.buffer).setUint32(MAGIC.length, json.length);
  out.set(json, MAGIC.length + 4);
  out.set(chunk, MAGIC.length + 4 + json.length);
  return out;
}

export function unpack(bytes: Uint8Array): { header?: Header; chunk: Uint8Array } {
  if (bytes.length < MAGIC.length + 4 || MAGIC.some((b, i) => bytes[i] !== b)) return { chunk: bytes };
  const length = new DataView(bytes.buffer, bytes.byteOffset).getUint32(MAGIC.length);
  const start = MAGIC.length + 4;
  try {
    const header = JSON.parse(new TextDecoder().decode(bytes.subarray(start, start + length)));
    const valid = header && WRITER.test(header.writer) && (header.prev === null || NAME.test(header.prev));
    if (!valid || (header.covered !== undefined && !validList(header.covered, NAME))) throw new Error();
    return { header, chunk: bytes.subarray(start + length) };
  } catch {
    throw new Error('云端同步文件头损坏');
  }
}

export const newWriter = () => crypto.randomUUID().replace(/-/g, '');

interface Pointer {
  writer: string;
  heads: string[];
  writers: string[];
}

function validList(list: unknown, pattern: RegExp): list is string[] {
  return Array.isArray(list) && list.every(item => typeof item === 'string' && pattern.test(item));
}

/** Only a 404 can mean a new collection. Never replace a registry which
 * couldn't be read (authentication, throttling, truncated JSON, etc). */
async function getJson(client: WebDavClient, path: string, signal: AbortSignal): Promise<Pointer | undefined> {
  try {
    const bytes = await responseBytes(await client.download(path, signal), 4 * 1024 * 1024, signal);
    const entry = JSON.parse(new TextDecoder().decode(bytes));
    if (!validList(entry?.writers, WRITER) || !entry.writers.length ||
        (path !== REGISTRY && (!validList(entry.heads, NAME) || !entry.heads.length || path !== HEADS + '/' + entry.writer + '.json'))) {
      throw new Error('云端设备索引无效');
    }
    return entry;
  } catch (e) {
    if (e instanceof DavError && e.status === 404) return;
    if (e instanceof SyntaxError) throw new Error('云端设备索引损坏');
    throw e;
  }
}

/** A missing pointer for an already registered writer is not an empty library. */
export async function readPointers(client: WebDavClient, known: Iterable<string>, signal: AbortSignal) {
  const registry = await getJson(client, REGISTRY, signal);
  const writers = new Set([...known, ...(registry?.writers ?? [])]);
  // A registry write may have been interrupted after publishing the first
  // pointer. Only a valid, readable pointer authorizes repairing the index.
  if (!registry) {
    const names = await listNames(client, HEADS, signal);
    for (const name of names) if (/^[a-f0-9]{32}\.json$/.test(name)) writers.add(name.slice(0, -5));
  }
  const heads = new Map<string, string[]>();
  const pending = [...writers];
  while (pending.length) {
    if (writers.size > 1024) throw new Error('云端设备索引过大');
    const batch = pending.splice(0, 4);
    const pointers = await Promise.all(batch.map(writer => getJson(client, HEADS + '/' + writer + '.json', signal)));
    for (const pointer of pointers) {
      if (!pointer) throw new Error('找不到云端同步记录，请核对 WebDAV 目录');
      heads.set(pointer.writer, pointer.heads);
      for (const other of pointer.writers) {
        if (writers.has(other)) continue;
        writers.add(other);
        pending.push(other);
      }
    }
  }
  return { writers, heads, registered: registry?.writers ?? [] };
}

type Write = (path: string, body: Blob) => Promise<void>;
const json = (value: unknown) => new Blob([JSON.stringify(value)], { type: 'application/json' });

/**
 * Points this writer's pointer at `latest`. The pointer is read, merged and written
 * back, then read again: a copy of this profile writing the same pointer at the same
 * time keeps its own head, and a lost write is noticed and retried.
 */
export async function publishPointer(client: WebDavClient, write: Write, writer: string, latest: string, replaced: string[], writers: Set<string>, signal: AbortSignal) {
  const path = `${HEADS}/${writer}.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await getJson(client, path, signal);
    const heads = new Set((current?.heads ?? []).filter((n) => !replaced.includes(n)));
    heads.add(latest);
    const pointer: Pointer = { writer, heads: [...heads].sort(), writers: [...new Set([...writers, ...(current?.writers ?? []), writer])].sort() };
    await write(path, json(pointer));
    const back = await getJson(client, path, signal);
    if (back?.heads.includes(latest)) return;
  }
  throw new Error('同步指针没能写入，请稍后重试');
}

/** Reconcile the full set of verified writers, including those restored by a reader. */
export async function register(client: WebDavClient, write: Write, writers: Set<string>, signal: AbortSignal) {
  for (let attempt = 0; attempt <= 4; attempt++) {
    const current = await getJson(client, REGISTRY, signal);
    const listed = current?.writers ?? [];
    if ([...writers].every(writer => listed.includes(writer))) return;
    if (attempt < 4) await write(REGISTRY, json({ writers: [...new Set([...listed, ...writers])].sort() }));
  }
  throw new Error('同步设备名单没能写入，请稍后重试');
}

export async function listed(client: WebDavClient, signal: AbortSignal) {
  return (await listNames(client, CHANGES, signal)).filter(name => NAME.test(name));
}

async function listNames(client: WebDavClient, path: string, signal: AbortSignal) {
  try {
    return await client.names(path, signal);
  } catch (e) {
    if (e instanceof DavError && [405, 501].includes(e.status)) return [];
    throw e;
  }
}
