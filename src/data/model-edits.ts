export const MODEL_LINK = 'transfer-model-link';
export const MODEL_KEY = 'transfer-model-key';
export const MODEL_EDIT = 'transfer-model-edit';
export const SESSION = 'paperpane-model-unlock';

export function notifyModelState() {
  const channel = new BroadcastChannel('paperpane-transfer');
  channel.postMessage({ key: MODEL_LINK });
  channel.close();
}

export function markModelEdit(tx: IDBTransaction) {
  tx.objectStore('meta').put({ key: MODEL_EDIT, value: crypto.randomUUID() });
  tx.addEventListener('complete', () => {
    notifyModelState();
    try {
      const runtime = (globalThis as { chrome?: { runtime?: { id?: string; sendMessage(message: unknown): Promise<unknown> } } }).chrome?.runtime;
      if (runtime?.id) void runtime.sendMessage({ type: 'PAPERPANE_SYNC', action: 'models' }).catch(() => {});
    } catch { /* the token survives a worker restart */ }
  }, { once: true });
}

type SessionCache = { generation: string; id: string; secret: string };
const session = () => (globalThis as { chrome?: { storage?: { session?: {
  get(k: string): Promise<Record<string, SessionCache>>;
  set(v: Record<string, SessionCache>): Promise<void>;
  remove(k: string): Promise<void>;
} } } }).chrome?.storage?.session;
export async function readSession() { return (await session()?.get(SESSION))?.[SESSION]; }
export async function rememberSession(data?: SessionCache) {
  if (!data) return session()?.remove(SESSION);
  const cache = session();
  if (!cache) throw new Error('本浏览器不支持会话解锁');
  await cache.set({ [SESSION]: data });
}
