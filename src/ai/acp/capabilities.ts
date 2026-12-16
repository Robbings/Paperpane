import type { CatalogModel } from '../model-catalog';
import { antigravity } from './registry.ts';

const cap = (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v > 0 && v <= 10_000_000 ? v : undefined;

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
          : undefined,
      reasoning: levels.length ? { kind: 'effort', values: levels } : { kind: 'auto' },
      contextWindow: cap(row.context_window ?? row.max_input_tokens),
      inputLimit: cap(row.max_input_tokens),
      maxOutputTokens: cap(row.max_tokens),
    });
  }
  return [
    ...models.filter((m) => m.modelId !== 'default'),
    {
      provider: '',
      protocol: antigravity.protocol,
      modelId: 'default',
      label: '跟随 Antigravity 默认模型',
      reasoning: { kind: 'auto' },
    },
  ];
}

// Runtime hints stay on this device, outside saved settings and WebDAV.
const windows = new Map<string, number>();
const key = (url: string, model: string) => JSON.stringify([url, model]);

export function rememberWindow(url: string, model: string, size: unknown) {
  const value = cap(size);
  if (value && model !== 'default') windows.set(key(url, model), value);
}

export function observedWindow(url: string, model: string) {
  return windows.get(key(url, model));
}
