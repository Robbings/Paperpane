import { browser } from 'wxt/browser';
import { onWorkerEdit } from '@/data/sync-edits';
import { ModelVault } from './models/vault';
import { PENDING, SYNC_STATUS } from './settings';
import type { SyncAction } from './triggers';
import { synchronizeV2 } from './v2/engine';
import { syncError } from './webdav-client';

const PERIODIC = 'paperpane-sync';
const RETRY = 'paperpane-sync-retry';

type Trigger = SyncAction | 'edit' | 'alarm' | 'startup';
type Job = { id: string; controller: AbortController; generation: string; automatic: boolean };

/** Single owner for manual, scheduled and edit-triggered rounds. All content
 * and the outbound queue live in IndexedDB, not in this worker's timers. */
export function installSync() {
  const db = new ModelVault();
  let modelTimer: ReturnType<typeof setTimeout> | undefined;
  const checkModels = async (job?: Job) => {
    const { dav } = await db.view();
    if (!dav || (!job && !dav.automatic)) return;
    const { phase } = await db.modelStatus();
    if (!['ready', 'pending', 'retry'].includes(phase)) return;
    await db.perform({ generation: job?.generation ?? dav.generation ?? 'legacy', job: job?.id,
      signal: job?.controller.signal ?? AbortSignal.timeout(120_000) }, { type: 'sync' });
  };
  let active: Job | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Infinity;
  let lastCheck = 0;
  let firstContentEdit = 0;

  const clear = () => {
    clearTimeout(timer);
    due = Infinity;
    firstContentEdit = 0;
  };
  const schedule = (delay: number, debounce = false) => {
    const now = Date.now();
    if (debounce) {
      // Wait for a pause in typing, without starving a continuously edited note.
      firstContentEdit ||= now;
      delay = Math.max(0, Math.min(delay, firstContentEdit + 12_000 - now));
    } else if (now + delay >= due) return;
    clearTimeout(timer);
    due = now + delay;
    timer = setTimeout(() => {
      clear();
      void start('edit').catch(() => {});
    }, delay);
  };
  const retry = async (when: number) => {
    const delay = Math.max(0, when - Date.now());
    if (delay < 25_000) schedule(delay);
    // A short timer gives fast retries while alive. The alarm covers worker eviction.
    await browser.alarms.create(RETRY, { when: Math.max(when, Date.now() + 30_000) });
  };

  async function configure() {
    const { dav } = await db.view();
    if (active && (!dav || (dav.generation ?? 'legacy') !== active.generation || (active.automatic && !dav.automatic))) {
      active.controller.abort();
    }
    if (dav?.automatic) {
      if (!(await browser.alarms.get(PERIODIC))) await browser.alarms.create(PERIODIC, { periodInMinutes: 5 });
    } else {
      clear();
      await Promise.all([browser.alarms.clear(PERIODIC), browser.alarms.clear(RETRY)]);
    }
  }

  async function recover() {
    await configure();
    if ((await db.modelStatus()).phase === 'pending') void checkModels().catch(() => {});
    await navigator.locks.request(PERIODIC, { ifAvailable: true }, async lock => {
      if (!lock || active) return;
      const { dav } = await db.view();
      if (!dav) return;
      const state = await db.status();
      if (state.phase === 'running') {
        const target = { generation: dav.generation ?? 'legacy', job: state.job };
        await db.saveSync(target, { [SYNC_STATUS]: { ...PENDING, message: '上次同步中断了', lastSuccess: state.lastSuccess } });
        if (dav.automatic) schedule(1_000);
      } else if (dav.automatic && state.retryAt) await retry(state.retryAt);
      else if (dav.automatic && state.pending) schedule(2_000);
    });
  }
  const ready = recover().catch(() => {});

  async function run(job: Job) {
    void checkModels(job).catch(() => {});
    try {
      await synchronizeV2(job.controller.signal, { job: job.id, automatic: job.automatic, generation: job.generation, verifyFiles: !job.automatic });
    } catch {
      // The engine persists the specific error and backoff, unless the
      // connection changed and this job no longer owns its status.
    } finally {
      if (active === job) active = undefined;
    }
    if (job.controller.signal.aborted || active) return;
    const [{ dav }, state] = await Promise.all([db.view(), db.status()]);
    if (!dav?.automatic || dav.cancelledJob === job.id || (dav.generation ?? 'legacy') !== job.generation) return;
    if (state.pending && !state.retryAfter) schedule(2_000);
    else if (state.retryAt) await retry(state.retryAt);
  }

  async function start(reason: Trigger, requested?: string) {
    await ready;
    const [{ dav }, state] = await Promise.all([db.view(), db.status()]);
    const generation = dav?.generation ?? 'legacy';
    if (requested && requested !== generation) throw new Error('同步设置已更改');
    // A new manual round can be requested before the old worker has unwound.
    // The engine lock still serializes the two rounds.
    if (active && (active.id === dav?.cancelledJob || active.controller.signal.aborted)) {
      active.controller.abort();
      active = undefined;
    }
    if (active || !dav) return;
    const automatic = reason !== 'manual';
    const limited = state.retryAfter && state.retryAfter > Date.now();
    if (limited && !automatic) {
      const time = new Date(state.retryAfter!).toLocaleTimeString('zh-CN', { hour12: false });
      throw new Error(`请在 ${time} 后重试`);
    }
    if (automatic) {
      const freshEdit = state.pending && state.phase === 'partial' && !limited;
      if (!dav.automatic || (state.blocked && !freshEdit)) return;
      if (state.retryAt && state.retryAt > Date.now() && !freshEdit) {
        await retry(state.retryAt);
        return;
      }
      if (reason === 'focus' && Date.now() - lastCheck < 10_000) return;
      if (reason === 'hide' && !state.pending) return;
    }
    lastCheck = Date.now();
    clear();
    const job = active = { id: crypto.randomUUID(), controller: new AbortController(), generation, automatic };
    void browser.alarms.clear(RETRY);
    void run(job).catch(() => {});
  }

  async function edited(kind: 'position' | 'content') {
    await ready;
    const { dav } = await db.view();
    if (!dav) return;
    // Status is derived from the committed token. Notify views without a
    // read/write transaction over the whole library on each scroll event.
    const channel = new BroadcastChannel('paperpane-transfer');
    channel.postMessage({ key: SYNC_STATUS });
    channel.close();
    if (dav.automatic && !active) schedule(kind === 'position' ? 15_000 : 2_000, kind === 'content');
  }
  onWorkerEdit(kind => void edited(kind).catch(() => {}));

  browser.runtime.onMessage.addListener((message, sender, reply) => {
    if (sender.id !== browser.runtime.id || !sender.url?.startsWith(browser.runtime.getURL('/'))) return;
    if (message?.type !== 'PAPERPANE_SYNC' && message?.type !== 'PAPERPANE_SYNC_EDIT') return;
    void (async () => {
      if (message.type === 'PAPERPANE_SYNC_EDIT') return edited(message.kind);
      await ready;
      const action: SyncAction = message.action;
      if (action === 'models') {
        clearTimeout(modelTimer);
        modelTimer = setTimeout(() => void checkModels().catch(() => {}), 1500);
      } else if (action === 'cancel') {
        if (active && message.job === active.id && message.generation === active.generation) active.controller.abort();
      } else if (action === 'configure') {
        await configure();
        if (message.start) await start(action, message.generation);
      } else if (['manual', 'focus', 'hide', 'online'].includes(action)) {
        await start(action, message.generation);
      }
    })().then(() => reply({ ok: true }), error => reply({ ok: false, error: syncError(error) }));
    return true;
  });
  browser.alarms.onAlarm.addListener(event => {
    if (event.name === PERIODIC || event.name === RETRY) void start('alarm').catch(() => {});
  });
  browser.runtime.onStartup.addListener(() => void start('startup').catch(() => {}));
}
