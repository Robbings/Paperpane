import { markSyncEdit } from './sync-edits';
import { PaperDatabase, type StoredDocument } from './database';
import { sentenceFinished, type ExtractedPaper, type SentenceTranslation, type TranslationRun } from '@/contracts/translation';
import type { DocumentRef } from '@/contracts/document';

const request = <T>(r: IDBRequest<T>) =>
  new Promise<T>((ok, no) => {
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });

export const TRANSLATION_BATCH_CACHE_PREFIX = 'llm-translation:v1:';
const CACHE_BATCHES_PER_BUCKET = 8;
const MAX_CACHED_BATCH_CHARACTERS = 32_000;

type CachedSentence = Pick<SentenceTranslation, 'text' | 'inferredMath'>;
interface CachedBatch extends DocumentRef {
  key: string;
  savedAt: number;
  outputs: CachedSentence[];
}

interface TranslationWalRecord {
  baseRevision: string;
  updatedAt: string;
  outputs: Record<string, SentenceTranslation>;
}

/** Durable records in meta, not cache. Uses lightweight WAL deltas during streaming + strict snapshots at checkpoints. */
export class TranslationStore extends PaperDatabase {
  private async transact<T>(
    write: boolean,
    action: (tx: IDBTransaction) => Promise<T>,
    options: { stores?: string[]; durability?: IDBTransactionDurability } = {},
  ): Promise<T> {
    const db = await this.open();
    const stores = options.stores ?? (write ? ['meta', 'documents', 'changes'] : ['meta']);
    const tx = db.transaction(stores, ('read' + (write ? 'write' : 'only')) as IDBTransactionMode, {
      durability: options.durability ?? 'strict',
    });
    const done = new Promise<void>((ok, no) => {
      tx.oncomplete = () => ok();
      tx.onabort = () => no(tx.error ?? new Error('存储操作失败'));
    });
    void done.catch(() => {});
    try {
      const value = await action(tx);
      await done;
      return value;
    } catch (e) {
      try {
        tx.abort();
      } catch {}
      await done.catch(() => {});
      throw e;
    }
  }

  private key(ref: DocumentRef) {
    return `translation:${ref.documentId}:${ref.fileVersion}`;
  }

  private walKey(ref: DocumentRef, runId: string) {
    return `translation-wal:${ref.documentId}:${ref.fileVersion}:${runId}`;
  }

  async extraction(ref: DocumentRef, version: string): Promise<ExtractedPaper | undefined> {
    return this.transact(false, async (tx) => (await request(tx.objectStore('meta').get(`${this.key(ref)}:source:${version}`)))?.value);
  }

  async saveExtraction(paper: ExtractedPaper) {
    await this.transact(true, async (tx) => {
      markSyncEdit(tx);
      tx.objectStore('meta').put({ key: `${this.key(paper)}:source:${paper.version}`, value: paper });
    });
  }

  async readCachedBatches(hashes: readonly string[]): Promise<(CachedSentence[] | undefined)[]> {
    return this.transact(false, async (tx) => {
      const cache = tx.objectStore('cache');
      const rows: (CachedBatch | undefined)[] = await Promise.all(
        hashes.map((hash) => request(cache.get(TRANSLATION_BATCH_CACHE_PREFIX + hash))),
      );
      return rows.map((row) => row?.outputs);
    }, { stores: ['cache'] });
  }

  async saveCachedBatch(ref: DocumentRef, hash: string, outputs: CachedSentence[]) {
    if (!outputs.length || outputs.reduce((length, out) => length + out.text.length, 0) > MAX_CACHED_BATCH_CHARACTERS) return;
    await this.transact(true, async (tx) => {
      const doc = await request(tx.objectStore('documents').get(ref.documentId)) as StoredDocument | undefined;
      if (!doc || doc.deletedAt || doc.fileVersion !== ref.fileVersion) return;
      const cache = tx.objectStore('cache');
      const key = TRANSLATION_BATCH_CACHE_PREFIX + hash;
      const bucket = TRANSLATION_BATCH_CACHE_PREFIX + hash.slice(0, 2);
      const rows = await request(cache.getAll(IDBKeyRange.bound(bucket, bucket + '\uffff'))) as CachedBatch[];
      const others = rows.filter((row) => row.key !== key);
      others.sort((a, b) => a.savedAt - b.savedAt);
      for (const row of others.slice(0, Math.max(0, others.length - CACHE_BATCHES_PER_BUCKET + 1))) {
        cache.delete(row.key);
      }
      cache.put({ ...ref, key, savedAt: Date.now(), outputs } satisfies CachedBatch);
    }, { stores: ['cache', 'documents'], durability: 'relaxed' });
  }

  async latest(ref: DocumentRef, selectionKey?: string): Promise<TranslationRun | undefined> {
    return this.transact(false, async (tx) => {
      const meta = tx.objectStore('meta'),
        prefix = this.key(ref);
      const pointer = selectionKey ? `${prefix}:selection:${selectionKey}:latest` : `${prefix}:latest`;
      const key = (await request(meta.get(pointer)))?.value;
      let chosen: TranslationRun | undefined = key ? (await request(meta.get(key)))?.value : undefined;
      if (!selectionKey && chosen?.scope?.kind === 'selection') {
        // Legacy selection tasks could replace the document pointer. Recover the newest
        // non-selection version, without deleting or modifying any historical records.
        const records = await request(meta.getAll(IDBKeyRange.bound(`${prefix}:run:`, `${prefix}:run:\uffff`)));
        chosen = records
          .map((row) => row.value as TranslationRun)
          .filter((run) => run.scope?.kind !== 'selection')
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
      }
      if (!chosen) return undefined;
      const wal = (await request(meta.get(this.walKey(ref, chosen.id))))?.value as TranslationWalRecord | undefined;
      if (wal?.baseRevision === chosen.revision) {
        for (const [id, out] of Object.entries(wal.outputs)) {
          chosen.outputs[id] = out.state === 'streaming' ? { ...out, state: 'partial' } : out;
        }
        if (wal.updatedAt > chosen.updatedAt) chosen.updatedAt = wal.updatedAt;
      }
      // Older runs recorded exhausted sentences as completed source-only results.
      for (const out of Object.values(chosen.outputs)) {
        if (out.state === 'original' && out.error) out.state = 'failed';
      }
      if (chosen.phase === 'completed' && chosen.requested.some((id) => !sentenceFinished(chosen.outputs[id]))) {
        chosen.phase = 'failed';
        chosen.error = '部分句子未译出，可重试未完成部分。';
      }
      return chosen;
    });
  }

  /**
   * Lightweight incremental WAL write for completed sentences between full snapshots.
   * Preserves optimistic revision checks without cloning or rewriting the entire `TranslationRun` or `changes` log.
   */
  async saveDelta(
    ref: DocumentRef,
    runId: string,
    expectedRevision: string,
    patch: { updatedAt: string; outputs: Record<string, SentenceTranslation> },
  ): Promise<void> {
    if (!Object.keys(patch.outputs).length) return;
    await this.transact(
      true,
      async (tx) => {
        const meta = tx.objectStore('meta');
        const runKey = `${this.key(ref)}:run:${runId}`;
        const current = (await request(meta.get(runKey)))?.value as TranslationRun | undefined;
        if (current?.revision !== expectedRevision) {
          throw new Error('译文已在其他窗口更新，请重新打开译文栏。');
        }
        const wKey = this.walKey(ref, runId);
        const existing = (await request(meta.get(wKey)))?.value as TranslationWalRecord | undefined;
        const baseOutputs = existing?.baseRevision === expectedRevision ? existing.outputs : {};
        meta.put({
          key: wKey,
          value: {
            baseRevision: expectedRevision,
            updatedAt: patch.updatedAt,
            outputs: { ...baseOutputs, ...patch.outputs },
          } satisfies TranslationWalRecord,
        });
      },
      { stores: ['meta'], durability: 'relaxed' },
    );
  }

  async saveRun(run: TranslationRun, expected?: string, options?: { recordChange?: boolean }): Promise<void> {
    await this.transact(true, async (tx) => {
      const meta = tx.objectStore('meta');
      const key = `${this.key(run)}:run:${run.id}`;
      const old = (await request(meta.get(key)))?.value as TranslationRun | undefined;
      if (old?.revision !== expected) throw new Error('译文已在其他窗口更新，请重新打开译文栏。');
      const docs = tx.objectStore('documents');
      const doc = (await request(docs.get(run.documentId))) as StoredDocument | undefined;
      if (!doc || doc.deletedAt || doc.fileVersion !== run.fileVersion)
        throw new Error('原文件版本已变化，请重新打开论文。');
      markSyncEdit(tx);
      meta.put({ key, value: run });
      meta.delete(this.walKey(run, run.id));
      if (run.scope?.kind === 'selection') {
        // Old callers without a stable selection key are retained as history only.
        if (run.selection?.key) meta.put({ key: `${this.key(run)}:selection:${run.selection.key}:latest`, value: key });
      } else {
        meta.put({ key: `${this.key(run)}:latest`, value: key });
      }
      const device = (await request(meta.get('deviceId')))?.value ?? crypto.randomUUID();
      meta.put({ key: 'deviceId', value: device });
      // Record-and-file promotion and change journal are atomic with the result.
      if (run.attempts.some((a) => a.raw.length) && doc.syncScope !== 'record-and-file') {
        const updated = { ...doc, syncScope: 'record-and-file' as const, updatedAt: run.updatedAt, revision: crypto.randomUUID() };
        docs.put(updated);
        tx.objectStore('changes').add({
          entity: 'document',
          entityId: doc.id,
          revision: updated.revision,
          baseRevision: doc.revision,
          deviceId: device,
          operation: 'upsert',
          at: run.updatedAt,
        });
      }
      if (options?.recordChange !== false) {
        tx.objectStore('changes').add({
          entity: 'translation',
          entityId: run.id,
          documentId: run.documentId,
          fileVersion: run.fileVersion,
          revision: run.revision,
          baseRevision: expected,
          deviceId: device,
          operation: 'upsert',
          at: run.updatedAt,
        });
      }
    });
  }
}
