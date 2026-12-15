import { sha256 } from '@/transfer/backup';
import { responseBytes } from '../engine';
import type { MergeVersion } from '../merge';
import type { ConnectionStore, PdfMode, SyncTarget } from '../settings';
import { DavError, type WebDavClient } from '../webdav-client';
import type { AutomergeApi } from './automerge';
import { CHANGES, HEADS, ROOT, listed, newWriter, pack, publishPointer, readPointers, register, unpack } from './discovery';
import type { Leaf } from './entries';

export const STATE = 'transfer-sync-v2';
const MAX_CHANGE = 256 * 1024 * 1024;
const CHECKPOINT_INTERVAL = 32;
export interface State {
  where: string;
  doc: Uint8Array;
  seen: string[];
  queue: { name: string; bytes: Uint8Array }[];
  ready?: boolean;
  writer?: string;
  last?: string;
  published?: string;
  writers?: string[];
  migrated?: boolean;
  /** A migration checkpoint can precede the first successful local restore. */
  awaitingFirstRestore?: true;
  pdfs?: PdfMode;
  /** Interrupted pre-upgrade captures may not yet have reached the library. */
  captured?: [string, Leaf][];
  pendingVersions?: MergeVersion[];
  checkpoint?: number;
  frontier?: Record<string, string[]>;
}

type Doc = Record<string, unknown>;
export type SyncContext = {
  client: WebDavClient;
  source: string;
  automatic?: boolean;
  connections: ConnectionStore;
  target: SyncTarget & { signal: AbortSignal };
};

/** One round owns this mutable copy. Persist the local merge and outbound
 * bytes together before the first PUT. Interrupted PUTs are idempotent. */
export class ChangeLog {
  private readonly seen: Set<string>;
  private readonly writers: Set<string>;
  private readonly writer: string;
  private registered = false;
  private readonly state: State;
  private tips: string[] = [];
  private listing: string[] = [];
  readonly report = { uploaded: 0, downloaded: 0 };
  frontierChanged = false;

  constructor(private readonly context: SyncContext, state: State) {
    this.state = state;
    this.writer = state.writer ?? newWriter();
    this.seen = new Set(state.seen);
    this.writers = new Set(state.writers);
  }

  get count() { return this.seen.size; }
  get unchanged() {
    return !this.state.queue.length && this.state.last === this.state.published &&
      this.registered &&
      this.tips.every(name => this.seen.has(name)) && this.listing.every(name => this.seen.has(name));
  }

  private async download(name: string) {
    const { client, target: { signal } } = this.context;
    const bytes = await responseBytes(await client.download(CHANGES + '/' + name, signal), MAX_CHANGE, signal);
    if (await sha256(bytes) !== name.slice(0, 64)) throw new Error('云端同步文件校验失败');
    return bytes;
  }

  /** A change may have been discovered through the listing in between its
   * PUT and the pointer PUT. A known tip can therefore be a real advance. */
  private async covers(tips: string[], missing: Set<string>) {
    const checked = new Set<string>();
    while (tips.length && missing.size) {
      const name = tips.pop()!;
      if (checked.has(name) || !this.seen.has(name)) continue;
      checked.add(name);
      const { header } = unpack(await this.download(name));
      for (const ancestor of header?.covered ?? []) missing.delete(ancestor);
      if (header?.prev) {
        missing.delete(header.prev);
        if (!header.covered?.includes(header.prev)) tips.push(header.prev);
      }
    }
    return !missing.size;
  }

  async discover() {
    const { client, target: { signal } } = this.context;
    const state = this.state;
    // With older versions a first pointer could be queued but never published.
    if (!state.published) this.writers.delete(this.writer);
    const found = await readPointers(client, this.writers, signal);
    this.listing = await listed(client, signal);
    this.tips = [...found.heads.values()].flat();
    const listedNames = new Set(this.listing);
    if (this.seen.size && !this.tips.length && !this.listing.length) {
      throw new Error('找不到原来的云端库，请核对 WebDAV 目录');
    }
    for (const [writer, heads] of found.heads) {
      const previous = state.frontier?.[writer];
      const missing = new Set(previous?.filter(head => !heads.includes(head)));
      const added = heads.filter(head => !previous?.includes(head));
      if (missing.size || added.length) this.frontierChanged = true;
      if (missing.size && added.every(head => this.seen.has(head)) && !await this.covers(added, missing)) {
        throw new Error('云端库已回退，请核对 WebDAV 目录');
      }
      // Stale listings are common on DAV bridges. Confirm by path rather
      // than silently treating a local "seen" entry as proof of remote data.
      for (const name of heads) {
        if (this.seen.has(name) && !listedNames.has(name) && !await client.hasFile(CHANGES + '/' + name, signal)) {
          throw new Error('找不到云端同步记录，请核对 WebDAV 目录');
        }
      }
    }
    if (state.published && !found.heads.get(this.writer)?.includes(state.published)) {
      if (!listedNames.has(state.published)) await this.download(state.published);
      state.published = undefined;
    }
    state.frontier = Object.fromEntries(found.heads);
    for (const id of found.writers) this.writers.add(id);
    this.registered = [...this.writers].every(id => found.registered.includes(id));
  }

  async pull(A: AutomergeApi, doc: Doc) {
    const { target: { signal } } = this.context;
    // Newest first. A verified self-contained checkpoint can cover the
    // historical listing and older pointer chains without another GET.
    const stack = [...this.listing, ...this.tips];
    const queued = new Set(this.state.queue.map(item => item.name));
    while (stack.length) {
      signal.throwIfAborted();
      const name = stack.pop()!;
      if (this.seen.has(name) || queued.has(name)) continue;
      const { header, chunk } = unpack(await this.download(name));
      doc = A.loadIncremental(doc, chunk);
      this.seen.add(name);
      this.report.downloaded++;
      if (header?.covered) {
        for (const covered of header.covered) this.seen.add(covered);
        this.state.checkpoint = Math.max(this.state.checkpoint ?? 0, header.covered.length);
      }
      if (header?.prev) stack.push(header.prev);
    }
    if (A.getMissingDeps(doc, A.getHeads(doc)).length) throw new Error('云端还有记录未取回，请重试');
    return doc;
  }

  async append(A: AutomergeApi, doc: Doc, before: string[]) {
    if (before.join() === A.getHeads(doc).join()) return;
    const state = this.state;
    const checkpoint = this.seen.size - (state.checkpoint ?? 0) >= CHECKPOINT_INTERVAL;
    const chunk = !before.length || checkpoint ? A.save(doc) : A.saveSince(doc, before);
    const header = { writer: this.writer, prev: state.last ?? null, covered: checkpoint ? [...this.seen] : undefined };
    const bytes = pack(header, chunk);
    if (bytes.length > MAX_CHANGE) throw new Error('同步记录超过容量限制');
    state.last = (await sha256(bytes)) + '.bin';
    state.queue.push({ name: state.last, bytes });
    if (checkpoint) state.checkpoint = this.seen.size;
  }

  snapshot(bytes: Uint8Array) {
    return { ...this.state, doc: bytes, seen: [...this.seen], writer: this.writer, writers: [...this.writers] };
  }

  async prepare() {
    // Joining an existing library is read-only until there are local changes.
    // If just one folder was removed, the first affected PUT recreates it.
    if (this.tips.length || this.listing.length) this.state.ready = true;
    if (!this.state.ready) await this.folders();
  }

  private async folders() {
    const { connections, target, client } = this.context;
    for (const dir of ['paperpane', ROOT, CHANGES, HEADS, 'paperpane/assets']) {
      await connections.check(target);
      await client.mkdir(dir, target.signal);
    }
    this.state.ready = true;
  }

  readonly write = async (path: string, body: Blob) => {
    const { connections, target, client } = this.context;
    await connections.check(target);
    try {
      await client.put(path, body, undefined, target.signal);
    } catch (e) {
      if (!(e instanceof DavError) || ![404, 409].includes(e.status)) throw e;
      await this.folders();
      await connections.check(target);
      await client.put(path, body, undefined, target.signal);
    }
  };

  async flush() {
    const { client, target: { signal } } = this.context;
    const state = this.state;
    for (const item of state.queue) {
      await this.write(CHANGES + '/' + item.name, new Blob([new Uint8Array(item.bytes)]));
      await this.download(item.name);
      this.seen.add(item.name);
      this.report.uploaded++;
    }
    if (state.last && state.last !== state.published) {
      if (!this.writers.has(this.writer)) this.registered = false;
      this.writers.add(this.writer);
      const replaced = state.published ? [state.published] : [];
      await publishPointer(client, this.write, this.writer, state.last, replaced, this.writers, signal);
      state.published = state.last;
      (state.frontier ??= {})[this.writer] = [state.last];
    }
    if (!this.registered && this.writers.size) {
      await register(client, this.write, this.writers, signal);
      this.registered = true;
    }
    state.queue = [];
  }
}
