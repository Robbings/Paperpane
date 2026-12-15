/** A change token is committed with the data. A worker notification is only a wakeup.
 * In particular, a suspended worker cannot be relied on to hear BroadcastChannel. */
export const SYNC_EDIT = 'transfer-sync-edit';
const marked = new WeakSet<IDBTransaction>();
type EditKind = 'content' | 'position';
let notifyWorker: ((kind: EditKind) => void) | undefined;

// Edits like automatic trash expiry occur in the worker itself.
export function onWorkerEdit(handler: (kind: EditKind) => void) { notifyWorker = handler; }

export function markSyncEdit(tx: IDBTransaction, kind: EditKind = 'content') {
  if (marked.has(tx)) return;
  marked.add(tx);
  tx.objectStore('meta').put({ key: SYNC_EDIT, value: crypto.randomUUID() });
  tx.addEventListener('complete', () => {
    if (notifyWorker) return notifyWorker(kind);
    try {
      const runtime = (globalThis as { chrome?: { runtime?: { id?: string; sendMessage(message: unknown): Promise<unknown> } } }).chrome?.runtime;
      if (runtime?.id) void runtime.sendMessage({ type: 'PAPERPANE_SYNC_EDIT', kind }).catch(() => {});
    } catch {
      // A page can outlive an extension update. Its durable token remains.
    }
  }, { once: true });
}
