import { browser } from 'wxt/browser';

import { antigravity } from '../registry';
const IDLE_DISCONNECT_MS = 10 * 60 * 1000;

interface PendingRequest {
  clientPort: ReturnType<typeof browser.runtime.connect>;
  sessionId?: string;
}

interface NativeConnection {
  hostName: string;
  port: ReturnType<typeof browser.runtime.connectNative>;
  pending: Map<string, PendingRequest>;
  idleTimer?: ReturnType<typeof setTimeout>;
}

function formatDisconnectReason(raw?: string): string {
  const text = (raw ?? '').trim();
  if (/not found|no such/i.test(text)) {
    return '未检测到本机 Antigravity Native Host，请先在终端运行一次 `pnpm bridge:install-native` 完成注册后重试。';
  }
  if (/forbidden|access|denied/i.test(text)) {
    return '当前扩展 ID 尚未获得本机 Native Host 授权，请重新运行一次 `pnpm bridge:install-native` 后重试。';
  }
  if (/exited/i.test(text)) {
    return '本机 Antigravity Native Host 启动后异常退出，请确认 Node 与 `agy` CLI 正常并重新运行 `pnpm bridge:install-native`。';
  }
  return text
    ? `本机 Antigravity Native Host 连接已断开：${text}`
    : '本机 Antigravity Native Host 连接已断开，请确认已运行 `pnpm bridge:install-native` 并已登录 `agy`。';
}

export function installAcpNativeBridge() {
  const connections = new Map<string, NativeConnection>();

  const scheduleIdleClose = (conn: NativeConnection) => {
    if (conn.idleTimer) clearTimeout(conn.idleTimer);
    if (conn.pending.size > 0) return;
    conn.idleTimer = setTimeout(() => {
      if (conn.pending.size === 0 && connections.get(conn.hostName) === conn) {
        connections.delete(conn.hostName);
        try {
          conn.port.disconnect();
        } catch {}
      }
    }, IDLE_DISCONNECT_MS);
  };

  const getConnection = (hostName: string): NativeConnection => {
    const existing = connections.get(hostName);
    if (existing) {
      if (existing.idleTimer) {
        clearTimeout(existing.idleTimer);
        existing.idleTimer = undefined;
      }
      return existing;
    }

    const nativePort = browser.runtime.connectNative(hostName);
    const conn: NativeConnection = {
      hostName,
      port: nativePort,
      pending: new Map(),
    };
    connections.set(hostName, conn);

    nativePort.onMessage.addListener((raw: unknown) => {
      const msg = raw as { id?: string; type?: string };
      const id = typeof msg?.id === 'string' ? msg.id : '';
      const entry = id ? conn.pending.get(id) : undefined;
      if (!entry) return;
      try {
        entry.clientPort.postMessage(msg);
      } catch {
        // The page can close between receiving a delta and forwarding it.
        conn.pending.delete(id);
        try {
          conn.port.postMessage({ id, type: 'cancel' });
        } catch {}
        scheduleIdleClose(conn);
        return;
      }
      if (
        msg.type === 'done' ||
        msg.type === 'error' ||
        msg.type === 'models_result' ||
        msg.type === 'health_result'
      ) {
        conn.pending.delete(id);
        scheduleIdleClose(conn);
      }
    });

    nativePort.onDisconnect.addListener(() => {
      if (conn.idleTimer) clearTimeout(conn.idleTimer);
      if (connections.get(hostName) === conn) connections.delete(hostName);
      const message = formatDisconnectReason(browser.runtime.lastError?.message);
      for (const [id, entry] of conn.pending) {
        try {
          entry.clientPort.postMessage({
            id,
            type: 'error',
            code: 'NATIVE_DISCONNECTED',
            message,
          });
        } catch {}
      }
      conn.pending.clear();
    });

    return conn;
  };

  browser.runtime.onConnect.addListener((clientPort) => {
    if (clientPort.name !== 'paperpane-acp' || clientPort.sender?.id !== browser.runtime.id ||
        !clientPort.sender.url?.startsWith(browser.runtime.getURL('/'))) return;
    let disconnected = false;
    const owned = new Map<string, { hostName: string; sessionId?: string }>();

    clientPort.onMessage.addListener((raw: unknown) => {
      const msg = raw as {
        id?: string;
        hostName?: string;
        type?: string;
        sessionId?: string;
        payload?: { sessionId?: string };
      };
      const id = typeof msg?.id === 'string' ? msg.id : '';
      const hostName = typeof msg?.hostName === 'string' ? msg.hostName : antigravity.host;
      if (!id || hostName !== antigravity.host) {
        try {
          clientPort.postMessage({
            id,
            type: 'error',
            code: 'INVALID_HOST',
            message: '无效的 Native Messaging Host 名称。',
          });
        } catch {}
        return;
      }

      if (msg.type === 'cancel') {
        const conn = connections.get(hostName);
        if (conn?.pending.get(id)?.clientPort === clientPort) {
          conn.pending.delete(id);
          try {
            conn.port.postMessage({ id, type: 'cancel', sessionId: msg.sessionId });
          } catch {}
          scheduleIdleClose(conn);
        }
        owned.delete(id);
        return;
      }

      if (owned.has(id)) return;
      owned.set(id, { hostName });
      void (async () => {
        try {
          if (
            browser.permissions?.contains &&
            !(await browser.permissions.contains({ permissions: ['nativeMessaging'] }))
          ) {
            clientPort.postMessage({
              id,
              type: 'error',
              code: 'PERMISSION_REQUIRED',
              message: '请在模型设置中保存并授予本机原生直连（Native Messaging）权限。',
            });
            return;
          }
          if (disconnected || !owned.has(id)) return;
          const conn = getConnection(hostName);
          if (conn.pending.has(id)) throw new Error('重复的请求标识');
          const sessionId = msg.payload?.sessionId;
          conn.pending.set(id, { clientPort, sessionId });
          owned.set(id, { hostName, sessionId });
          conn.port.postMessage({ id, type: msg.type, payload: msg.payload });
        } catch (err) {
          const conn = connections.get(hostName);
          if (conn?.pending.get(id)?.clientPort === clientPort) {
            conn.pending.delete(id);
            scheduleIdleClose(conn);
          }
          owned.delete(id);
          try {
            clientPort.postMessage({
              id,
              type: 'error',
              code: 'NATIVE_CONNECT_FAILED',
              message: formatDisconnectReason(err instanceof Error ? err.message : String(err)),
            });
          } catch {}
        }
      })();
    });

    clientPort.onDisconnect.addListener(() => {
      disconnected = true;
      for (const [id, info] of owned) {
        const conn = connections.get(info.hostName);
        if (!conn) continue;
        if (conn.pending.get(id)?.clientPort === clientPort && conn.pending.delete(id)) {
          try {
            conn.port.postMessage({ id, type: 'cancel', sessionId: info.sessionId });
          } catch {}
          scheduleIdleClose(conn);
        }
      }
      owned.clear();
    });
  });
}
