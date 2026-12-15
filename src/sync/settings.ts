import { MODEL_KEY, MODEL_LINK, rememberSession } from '@/data/model-edits';
import { PaperDatabase } from '@/data/database';
import { SYNC_EDIT } from '@/data/sync-edits';
import type { DavConnection } from './webdav-client';

export type PdfMode = 'all' | 'on-demand';
export interface SyncState {
  phase: 'idle' | 'running' | 'failed' | 'conflicts' | 'success' | 'partial';
  message?: string;
  lastSuccess?: string;
  /** Only describes the local edits included in a complete round. */
  verifiedEdit?: string;
  pending?: boolean;
  conditional?: boolean;
  job?: string;
  failedFiles?: number;
  retryAt?: number;
  /** A provider deadline also applies to explicit attempts. */
  retryAfter?: number;
  blocked?: boolean;
  processedEdit?: string;
  failures?: number;
}

export interface TransferConnections {
  dav?: {
    url: string;
    username: string;
    hasPassword: boolean;
    automatic: boolean;
    conditional: boolean;
    generation?: string;
    /** Revoke this round without invalidating a reader's independent PDF fetch. */
    cancelledJob?: string;
    pdfs?: PdfMode;
  };
  zotero?: { userId: string; hasKey: boolean; writable: boolean; fileStorage?: ZoteroFileStorage };
}
export type ZoteroFileStorage = 'zotero' | 'webdav';
export const zoteroFileStorage = (view: TransferConnections): ZoteroFileStorage =>
  view.dav && view.zotero?.fileStorage === 'webdav' ? 'webdav' : 'zotero';

export const SYNC_STATUS = 'transfer-sync-state';
const CONFIG = 'transfer-connections';
const SECRET = 'transfer-secret-dav';
export const PENDING: SyncState = { phase: 'idle', pending: true, message: '有改动待同步' };
export interface SyncTarget { generation: string; job?: string; signal?: AbortSignal }

export function checkTarget(view: TransferConnections | undefined, target: SyncTarget) {
  target.signal?.throwIfAborted();
  if (!view?.dav || (view.dav.generation ?? 'legacy') !== target.generation) throw new Error('同步设置已更改');
  if (target.job && view.dav.cancelledJob === target.job) throw new DOMException('同步已取消', 'AbortError');
}

function broadcast(key: string) {
  const channel = new BroadcastChannel('paperpane-transfer');
  channel.postMessage({ key });
  channel.close();
}

export function value<T>(store: IDBObjectStore, key: string): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const request = store.get(key);
    request.onsuccess = () => resolve(request.result?.value);
    request.onerror = () => reject(request.error);
  });
}

/** Credentials never leave the request owner via a UI snapshot or backup. */
export class ConnectionStore extends PaperDatabase {
  async raw<T>(key: string) {
    return value<T>((await this.open()).transaction('meta').objectStore('meta'), key);
  }
  async view(): Promise<TransferConnections> { return await this.raw<TransferConnections>(CONFIG) ?? {}; }
  dav() { return this.raw<DavConnection>(SECRET); }
  zotero() { return this.raw<string>('transfer-secret-zotero'); }

  /** Read the target and its credentials in the same transaction, including for pre-upgrade profiles. */
  async session() {
    const store = (await this.open()).transaction('meta').objectStore('meta');
    const [config, connection] = await Promise.all([value<TransferConnections>(store, CONFIG), value<DavConnection>(store, SECRET)]);
    const dav = config?.dav;
    if (!dav || !connection) throw new Error('还没有连接 WebDAV');
    return { connection, generation: dav.generation ?? 'legacy', pdfs: dav.pdfs ?? 'all', automatic: dav.automatic };
  }

  async check(target: SyncTarget) { checkTarget(await this.view(), target); }

  protected async update(change: (store: IDBObjectStore) => Promise<Record<string, unknown>>, notify?: string) {
    const tx = (await this.open()).transaction('meta', 'readwrite', { durability: 'strict' });
    const store = tx.objectStore('meta');
    const done = new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok();
      tx.onabort = () => no(tx.error ?? new Error('同步状态保存失败'));
    });
    void done.catch(() => {});
    try {
      const entries = await change(store);
      for (const [key, value] of Object.entries(entries)) store.put({ key, value });
      await done;
      if (notify && Object.keys(entries).length) broadcast(notify);
    } catch (error) {
      try { tx.abort(); } catch {}
      await done.catch(() => {});
      throw error;
    }
  }

  write(key: string, data: unknown) { return this.update(async () => ({ [key]: data }), key); }

  /** The settings page can revoke a job even while the worker is inside
   * synchronous WASM. Check ownership and unlock the UI in one transaction. */
  cancelSync(generation: string, job: string) {
    return this.update(async store => {
      const [view, state] = await Promise.all([value<TransferConnections>(store, CONFIG), value<SyncState>(store, SYNC_STATUS)]);
      checkTarget(view, { generation });
      if (!job || state?.phase !== 'running' || state.job !== job) return {};
      return {
        [CONFIG]: { ...view, dav: { ...view!.dav, cancelledJob: job } },
        [SYNC_STATUS]: { phase: 'idle', message: '同步已取消', lastSuccess: state.lastSuccess },
      };
    }, SYNC_STATUS);
  }

  /** No library scans for progress, queue checkpoints or a final compare-and-set. */
  saveSync(target: SyncTarget, entries: Record<string, unknown>) {
    return this.update(async store => {
      checkTarget(await value<TransferConnections>(store, CONFIG), target);
      return entries;
    }, SYNC_STATUS in entries ? SYNC_STATUS : undefined);
  }

  async finish(target: SyncTarget, state: SyncState, edit: string | undefined) {
    let pending = false;
    await this.update(async store => {
      const [view, latest] = await Promise.all([value<TransferConnections>(store, CONFIG), value<string>(store, SYNC_EDIT)]);
      checkTarget(view, target);
      pending = latest !== edit;
      const result = state.phase === 'partial' ? { ...state, processedEdit: edit, pending }
        : pending ? { ...state, ...PENDING }
        : state.phase === 'success' ? { ...state, lastSuccess: new Date().toISOString(), verifiedEdit: edit }
        : state;
      return { [SYNC_STATUS]: result };
    }, SYNC_STATUS);
    return pending;
  }

  async status(): Promise<SyncState> {
    const store = (await this.open()).transaction('meta').objectStore('meta');
    const [state, edit] = await Promise.all([value<SyncState>(store, SYNC_STATUS), value<string>(store, SYNC_EDIT)]);
    if (state?.phase === 'success' && edit !== state.verifiedEdit) return { ...state, ...PENDING };
    if (state?.phase === 'partial' && edit !== state.processedEdit) return { ...state, pending: true };
    return state ?? { phase: 'idle' };
  }

  private changeConnections(change: (view: TransferConnections, store: IDBObjectStore) => Record<string, unknown> | Promise<Record<string, unknown>>) {
    return this.update(async store => {
      const view = await value<TransferConnections>(store, CONFIG) ?? {};
      return { ...await change(view, store), [CONFIG]: view };
    }, CONFIG);
  }

  async saveDav(connection: DavConnection, conditional: boolean, automatic = false, pdfs?: PdfMode) {
    const generation = crypto.randomUUID();
    await this.changeConnections(async (view, store) => {
      const same = view.dav?.url === connection.url && view.dav?.username === connection.username;
      view.dav = {
        url: connection.url, username: connection.username, hasPassword: !!connection.password,
        automatic, conditional, generation, pdfs: pdfs ?? view.dav?.pdfs ?? 'all',
      };
      const previous = same && await value<SyncState>(store, SYNC_STATUS);
      const status = previous ? { ...PENDING, lastSuccess: previous.lastSuccess } : { phase: 'idle' };
      return { [SECRET]: connection, [SYNC_STATUS]: status, ...(!same && { [MODEL_KEY]: undefined, [MODEL_LINK]: undefined }) };
    });
    await rememberSession().catch(() => {});
    return generation;
  }

  /** Never re-save a password or reconnect a disconnected account when toggling a switch. */
  setSyncOptions(generation: string, patch: { automatic?: boolean; pdfs?: PdfMode }) {
    return this.changeConnections(async (view, store) => {
      checkTarget(view, { generation });
      const previous = await value<SyncState>(store, SYNC_STATUS);
      if (previous?.phase === 'running') throw new Error('请先取消正在进行的同步');
      const changed = patch.pdfs && patch.pdfs !== (view.dav!.pdfs ?? 'all');
      Object.assign(view.dav!, patch);
      if (changed && previous?.phase === 'success') return { [SYNC_STATUS]: { ...PENDING, lastSuccess: previous.lastSuccess } };
      return {};
    });
  }

  saveZotero(key: string, userId: string, writable: boolean) {
    return this.changeConnections(view => {
      view.zotero = { userId, hasKey: !!key, writable, ...(view.zotero?.fileStorage ? { fileStorage: view.zotero.fileStorage } : {}) };
      return { 'transfer-secret-zotero': key };
    });
  }
  saveZoteroStorage(fileStorage: ZoteroFileStorage) {
    return this.changeConnections(view => {
      if (!view.zotero) throw new Error('请先连接 Zotero');
      view.zotero.fileStorage = fileStorage;
      return {};
    });
  }
  async disconnect(service: 'dav' | 'zotero') {
    await this.changeConnections(view => {
      delete view[service];
      return service === 'dav' ? { [SECRET]: undefined, [MODEL_KEY]: undefined, [MODEL_LINK]: undefined, [SYNC_STATUS]: { phase: 'idle' } } : { 'transfer-secret-zotero': undefined };
    });
    if (service === 'dav') await rememberSession().catch(() => {});
  }
}
