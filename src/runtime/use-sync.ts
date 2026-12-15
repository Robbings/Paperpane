import { useEffect, useState } from 'react';
import { ConnectionStore, type TransferConnections, type SyncState } from '@/sync/settings';
import type { StatusSummary } from '@/ui/settings/types';

export function useSync() {
  const [connections, setConnections] = useState<TransferConnections>({});
  const [state, setState] = useState<SyncState>({ phase: 'idle' });
  const [error, setError] = useState('');
  useEffect(() => {
    const db = new ConnectionStore();
    let live = true, ticket = 0;
    let pending: Promise<void> = Promise.resolve();
    const load = () => {
      const epoch = ++ticket;
      pending = pending.then(async () => {
        if (!live || ticket !== epoch) return;
        try {
          const [config, status] = await Promise.all([db.view(), db.status()]);
          if (!live || ticket !== epoch) return;
          setConnections(config);
          setState(status);
          setError('');
        } catch {
          if (live && ticket === epoch) setError('同步状态读取失败');
        }
      });
    };
    const channel = new BroadcastChannel('paperpane-transfer');
    channel.onmessage = load;
    window.addEventListener('focus', load);
    load();
    return () => {
      live = false;
      channel.close();
      window.removeEventListener('focus', load);
      void pending.finally(() => db.close());
    };
  }, []);
  const sync: StatusSummary['sync'] = error ? 'failed' : !connections.dav ? 'unconfigured'
    : state.phase === 'success' ? 'synced' : state.phase === 'running' ? 'syncing'
    : state.phase === 'failed' ? 'failed' : 'pending';
  const status = {
    sync, syncImplemented: true, syncConfigured: !!connections.dav, lastSyncedAt: state.lastSuccess ?? null,
    syncFailedFiles: connections.dav && state.phase === 'partial' ? state.failedFiles : undefined,
    syncMessage: error || (!connections.dav ? '数据仅保存在本机'
      : state.phase === 'partial' ? `${state.failedFiles} 个附件待重试`
      : state.phase === 'idle' ? state.message ?? '已连接，尚未同步' : undefined),
  };
  return { connections, state, status, error };
}
