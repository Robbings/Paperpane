import { browser } from 'wxt/browser';

export type SyncAction = 'manual' | 'models' | 'cancel' | 'configure' | 'focus' | 'hide' | 'online';

export async function requestSync(action: SyncAction, options: { generation?: string; job?: string; start?: boolean } = {}) {
  const reload = '请在扩展管理页重新加载纸间';
  if (!browser.runtime?.id) throw new Error(reload);
  const response: { ok: boolean; error?: string } | undefined = await browser.runtime.sendMessage({
    type: 'PAPERPANE_SYNC', action, ...options,
  }).catch(() => undefined);
  if (!response?.ok) throw new Error(response?.error ?? reload);
}

/** The page only nudges the worker. Unmounting it cannot abort a transfer. */
export function installSyncWakeups() {
  if (!browser.runtime?.id) return;
  const wake = (action: SyncAction) => void requestSync(action).catch(() => {});
  const focus = () => { if (document.visibilityState === 'visible') wake('focus'); };
  window.addEventListener('focus', focus);
  window.addEventListener('online', () => wake('online'));
  document.addEventListener('visibilitychange', () => wake(document.visibilityState === 'visible' ? 'focus' : 'hide'));
  focus();
}
