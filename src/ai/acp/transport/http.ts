import type { CatalogModel } from '../../model-catalog';
import type { ModelRequest } from '../../model-request';
import type { Usage } from '../../types';

export const DEFAULT_NATIVE_ACP_HOST = 'com.paperpane.agy_acp';
export const DEFAULT_NATIVE_ACP_URL = `native://${DEFAULT_NATIVE_ACP_HOST}`;
export const ACP_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const NATIVE_HOST_RE = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;

export function isNativeAcpUrl(raw: string): boolean {
  return raw.trim().toLowerCase().startsWith('native://');
}

export function parseNativeAcpHost(raw: string): string {
  const trimmed = raw.trim();
  const match = /^native:\/\/([a-z0-9_.]+)\/?$/i.exec(trimmed);
  const host = match?.[1]?.toLowerCase() ?? '';
  if (!NATIVE_HOST_RE.test(host)) {
    throw new Error('原生直连地址格式应为 native://com.paperpane.agy_acp。');
  }
  return host;
}

export function assertLocalAcpUrl(rawBaseUrl: string): string {
  if (isNativeAcpUrl(rawBaseUrl)) {
    return `native://${parseNativeAcpHost(rawBaseUrl)}`;
  }
  const url = new URL(rawBaseUrl.trim());
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('Antigravity (ACP) 桥接地址应为 native:// 或本机 HTTP 地址。');
  }
  if (!ACP_LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error('Antigravity (ACP) 仅支持原生直连（native://）或本机回环地址（127.0.0.1 / localhost）。');
  }
  return url.href.replace(/\/$/, '').replace(/\/acp(?:\/(?:turn|models|cancel|health))?$/, '');
}

const cap = (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 10_000_000
    ? v
    : undefined;

export function mapAcpModels(rawRows: unknown): CatalogModel[] {
  if (!Array.isArray(rawRows)) {
    throw new Error('本机 Antigravity ACP 返回的模型列表格式不正确。');
  }
  const models: CatalogModel[] = [];
  for (const row of rawRows as any[]) {
    if (!row || typeof row.id !== 'string' || !row.id.trim()) continue;
    const effort = row.capabilities?.effort;
    const levels =
      effort && typeof effort === 'object'
        ? Object.entries(effort)
            .filter(([k, v]) => k !== 'supported' && (v as any)?.supported === true)
            .map(([k]) => k)
        : [];
    models.push({
      provider: '',
      modelId: row.id.trim(),
      label:
        typeof row.display_name === 'string' && row.display_name.trim()
          ? row.display_name.trim().slice(0, 200)
          : row.id.trim(),
      protocol: 'antigravity-acp',
      vision:
        typeof row.capabilities?.image_input?.supported === 'boolean'
          ? row.capabilities.image_input.supported
          : true,
      reasoning: levels.length ? { kind: 'effort', values: levels } : { kind: 'auto' },
      contextWindow: cap(row.context_window ?? row.max_input_tokens) ?? 1_048_576,
      inputLimit: cap(row.max_input_tokens),
      maxOutputTokens: cap(row.max_tokens),
    });
  }
  return models;
}

export async function discoverAcpModels(
  baseUrl: string,
  key: string,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<CatalogModel[]> {
  signal.throwIfAborted();
  const base = assertLocalAcpUrl(baseUrl);
  const headers: Record<string, string> = {};
  if (key) headers.Authorization = `Bearer ${key}`;

  const response = await fetcher(`${base}/acp/models`, {
    method: 'GET',
    headers,
    credentials: 'omit',
    redirect: 'error',
    signal,
  }).catch((e) => {
    if (signal.aborted) throw signal.reason;
    throw new Error(
      e?.name === 'TimeoutError'
        ? '连接本机 Antigravity ACP 桥接超时，请确认桥接服务正在运行。'
        : '无法连接本机 Antigravity ACP 桥接服务，请先在终端启动桥接程序（默认 http://127.0.0.1:4318）。',
    );
  });

  if (!response.ok) {
    let detail = '';
    try {
      const errJson = (await response.json()) as { error?: { message?: string } };
      detail = errJson?.error?.message ?? '';
    } catch {}
    if (response.status === 401 || response.status === 403) {
      throw new Error(detail || 'Antigravity ACP 桥接密钥无效或未登录，请检查本地 Token 与 agy 登录状态。');
    }
    throw new Error(detail || `本机 Antigravity ACP 桥接返回 HTTP ${response.status}。`);
  }

  const data = (await response.json()) as { data?: unknown };
  return mapAcpModels(data?.data);
}

export interface AcpTurnOptions {
  baseUrl: string;
  key: string;
  modelId: string;
  reasoning?: string;
  stateless?: boolean;
  timeoutSec: number;
  request: ModelRequest;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}

export async function runAcpTurn({
  baseUrl,
  key,
  modelId,
  reasoning,
  stateless = false,
  timeoutSec,
  request,
  signal,
  fetcher = fetch,
}: AcpTurnOptions): Promise<Usage> {
  const base = assertLocalAcpUrl(baseUrl);
  const started = performance.now();
  let first: number | undefined;
  const usage: Usage = { elapsedMs: 0 };

  const notifyUsage = () => {
    usage.elapsedMs = Math.round(performance.now() - started);
    usage.firstTokenMs = first;
    request.onUsage?.({ ...usage });
  };

  const applyUsage = (u: any) => {
    if (!u || typeof u !== 'object') return;
    if (typeof u.input === 'number') usage.input = u.input;
    if (typeof u.output === 'number') usage.output = u.output;
    if (typeof u.cached === 'number') usage.cached = u.cached;
    if (typeof u.reasoning === 'number') usage.reasoning = u.reasoning;
    notifyUsage();
  };

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;

  const onAbort = () => {
    void fetcher(`${base}/acp/cancel`, {
      method: 'POST',
      headers,
      credentials: 'omit',
      redirect: 'error',
      body: JSON.stringify({ sessionId: request.sessionId }),
    }).catch(() => {});
  };
  signal.addEventListener('abort', onAbort, { once: true });

  const requestSignal = AbortSignal.any([
    signal,
    AbortSignal.timeout(Math.max(10, timeoutSec) * 1000),
  ]);

  try {
    signal.throwIfAborted();
    request.onDispatch?.();

    const response = await fetcher(`${base}/acp/turn`, {
      method: 'POST',
      headers,
      credentials: 'omit',
      redirect: 'error',
      body: JSON.stringify({
        sessionId: request.sessionId,
        modelId,
        reasoning,
        stateless,
        system: request.system,
        messages: request.messages,
      }),
      signal: requestSignal,
    }).catch((e) => {
      if (signal.aborted) throw signal.reason;
      throw new Error(
        e?.name === 'TimeoutError'
          ? '本机 Antigravity ACP 响应超时'
          : '无法连接到本机 Antigravity ACP 桥接服务，请先在终端启动桥接程序（pnpm bridge:acp）。',
      );
    });

    if (!response.ok) {
      let msg = `本机 Antigravity ACP 桥接返回 HTTP ${response.status}`;
      try {
        const err = (await response.json()) as { error?: { message?: string } };
        if (err?.error?.message) msg = err.error.message;
      } catch {}
      throw new Error(msg);
    }

    if (!response.body) throw new Error('Antigravity ACP 未返回响应流。');

    let received = '';
    let completed = false;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let bytes = 0;

    const handleBlock = (block: string) => {
      const raw = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trim())
        .join('\n');
      if (!raw || raw === '[DONE]') return;
      const evt = JSON.parse(raw);
      if (evt.type === 'delta' && typeof evt.text === 'string' && evt.text) {
        if (first === undefined) first = Math.round(performance.now() - started);
        received += evt.text;
        request.onText(evt.text);
        notifyUsage();
      } else if (evt.type === 'usage') {
        applyUsage(evt.usage);
      } else if (evt.type === 'done') {
        applyUsage(evt.usage);
        completed = !evt.stopReason || evt.stopReason === 'end_turn';
      } else if (evt.type === 'error') {
        throw new Error(evt.message || 'Antigravity ACP 调用失败。');
      }
    };

    try {
      while (true) {
        const { value, done } = await reader.read().catch((e) => {
          if (signal.aborted) throw signal.reason;
          throw new Error(
            e?.name === 'TimeoutError'
              ? '本机 Antigravity ACP 输出超时'
              : '与本机 Antigravity ACP 桥接的连接中断',
          );
        });
        if (done) break;
        bytes += value.length;
        if (bytes > 8_000_000) {
          throw new Error('模型返回内容过大，已保留收到的部分。');
        }
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          handleBlock(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleBlock(buffer);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    notifyUsage();
    if (completed && !received.trim()) {
      throw new Error('Antigravity 未返回回答内容，请重试。');
    }
    if (!completed) {
      throw new Error('Antigravity 输出未正常结束，部分内容已保留，可重新生成。');
    }
    return usage;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}
