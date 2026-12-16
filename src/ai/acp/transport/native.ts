import { browser } from 'wxt/browser';
import type { CatalogModel } from '../../model-catalog';
import type { ModelRequest } from '../../model-request';
import type { Usage } from '../../types';
import { mapAcpModels, rememberWindow } from '../capabilities';
import { parseNativeAcpHost } from '../registry';
import { turnDeadline } from './deadline';

function openBridgePort() {
  if (!browser.runtime?.connect) {
    throw new Error('原生直连仅在浏览器扩展中可用（本地网页预览请改用 http://127.0.0.1:4318）。');
  }
  return browser.runtime.connect({ name: 'paperpane-acp' });
}

export async function discoverNativeAcpModels(
  baseUrl: string,
  signal: AbortSignal,
): Promise<CatalogModel[]> {
  signal.throwIfAborted();
  const hostName = parseNativeAcpHost(baseUrl);
  const port = openBridgePort();
  const id = crypto.randomUUID();

  return new Promise<CatalogModel[]>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      try {
        port.disconnect();
      } catch {}
      fn();
    };

    const onAbort = () => {
      try {
        port.postMessage({ id, hostName, type: 'cancel' });
      } catch {}
      finish(() => reject(signal.reason ?? new DOMException('已取消', 'AbortError')));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    port.onMessage.addListener((raw: unknown) => {
      const msg = raw as { id?: string; type?: string; data?: unknown; message?: string };
      if (msg?.id !== id) return;
      if (msg.type === 'models_result') {
        finish(() => {
          try {
            resolve(mapAcpModels(msg.data));
          } catch (err) {
            reject(err);
          }
        });
      } else if (msg.type === 'error') {
        finish(() => reject(new Error(msg.message || '获取本机 Antigravity 模型列表失败。')));
      }
    });

    port.onDisconnect.addListener(() => {
      finish(() =>
        reject(
          new Error(
            browser.runtime.lastError?.message ||
              '与扩展后台的 Native Messaging 通道已断开，请重新加载扩展后重试。',
          ),
        ),
      );
    });

    try {
      port.postMessage({ id, hostName, type: 'models' });
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

export interface NativeAcpTurnOptions {
  baseUrl: string;
  modelId: string;
  reasoning?: string;
  stateless?: boolean;
  timeoutSec: number;
  request: ModelRequest;
  signal: AbortSignal;
}

export async function runNativeAcpTurn({
  baseUrl,
  modelId,
  reasoning,
  stateless = false,
  timeoutSec,
  request,
  signal: parent,
}: NativeAcpTurnOptions): Promise<Usage> {
  parent.throwIfAborted();
  const hostName = parseNativeAcpHost(baseUrl);
  const port = openBridgePort();
  const deadline = turnDeadline(parent, timeoutSec);
  const signal = deadline.signal;
  const id = crypto.randomUUID();
  const started = performance.now();
  let first: number | undefined;
  const usage: Usage = { elapsedMs: 0 };
  let received = '';

  const notifyUsage = () => {
    usage.elapsedMs = Math.round(performance.now() - started);
    usage.firstTokenMs = first;
    request.onUsage?.({ ...usage });
  };

  const applyUsage = (u: any) => {
    if (!u || typeof u !== 'object') return;
    rememberWindow(baseUrl, modelId, u.contextWindow);
    if (typeof u.input === 'number') usage.input = u.input;
    if (typeof u.output === 'number') usage.output = u.output;
    if (typeof u.cached === 'number') usage.cached = u.cached;
    if (typeof u.reasoning === 'number') usage.reasoning = u.reasoning;
    notifyUsage();
  };

  return new Promise<Usage>((resolve, reject) => {
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      deadline.dispose();
      signal.removeEventListener('abort', onAbort);
      try {
        port.disconnect();
      } catch {}
      fn();
    };

    const onAbort = () => {
      try {
        port.postMessage({ id, hostName, type: 'cancel', sessionId: request.sessionId });
      } catch {}
      finish(() => reject(signal.reason ?? new DOMException('已取消', 'AbortError')));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    port.onMessage.addListener((raw: unknown) => {
      const msg = raw as {
        id?: string;
        type?: string;
        text?: string;
        usage?: unknown;
        stopReason?: string;
        message?: string;
      };
      if (msg?.id !== id) return;
      if (msg.type === 'delta' || msg.type === 'usage') deadline.progress();

      if (msg.type === 'delta' && typeof msg.text === 'string' && msg.text) {
        if (first === undefined) first = Math.round(performance.now() - started);
        received += msg.text;
        request.onText(msg.text);
        notifyUsage();
      } else if (msg.type === 'usage') {
        applyUsage(msg.usage);
      } else if (msg.type === 'done') {
        applyUsage(msg.usage);
        notifyUsage();
        const completed = !msg.stopReason || msg.stopReason === 'end_turn';
        if (completed && !received.trim()) {
          finish(() => reject(new Error('Antigravity 未返回回答内容，请重试。')));
        } else if (!completed) {
          finish(() => reject(new Error('Antigravity 输出未正常结束，部分内容已保留，可重新生成。')));
        } else {
          finish(() => resolve(usage));
        }
      } else if (msg.type === 'error') {
        finish(() => reject(new Error(msg.message || 'Antigravity ACP 调用失败。')));
      }
    });

    port.onDisconnect.addListener(() => {
      finish(() =>
        reject(
          new Error(
            browser.runtime.lastError?.message ||
              '与本机 Antigravity Native Host 的连接中断，请确认已运行 `pnpm bridge:install-native`。',
          ),
        ),
      );
    });

    try {
      request.onDispatch?.();
      port.postMessage({
        id,
        hostName,
        type: 'turn',
        payload: {
          sessionId: request.sessionId,
          modelId,
          reasoning,
          stateless,
          system: request.system,
          messages: request.messages,
        },
      });
    } catch (error) {
      finish(() => reject(error));
    }
  });
}
