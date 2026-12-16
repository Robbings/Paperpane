import { endpointUrl, isAcpProtocol, isModelProtocol, isNativeAcpUrl, isValidAcpUrl } from '@/ai/model-configuration';
import { modelProblems } from '@/ai/model-capabilities';
import type { SettingsView } from '@/ui/settings/types';
import type { OverviewCardDef } from '@/ui/reader/overview/types';
import { stable } from '../merge';

export const MODELS = 'modelSettings-v1';
export const TEMPLATE = 'overview-template-v1';
export const API = 'translation-api:';
export type Stored = { view: SettingsView; keys: Record<string, string> };
export type Config = Pick<SettingsView, 'endpoints' | 'models' | 'defaultModelId' | 'features' | 'prompts' |
  'translationEngine' | 'selectionTranslationEngine'> & {
  translationApis: NonNullable<SettingsView['translationApis']>;
  keys: Record<string, string>;
  cards?: OverviewCardDef[];
};

function valid(ok: unknown): asserts ok {
  if (!ok) throw new Error('模型配置无效，请检查接口和模型');
}
function unique(entries: { id: string }[]) {
  valid(entries.every(e => e && typeof e.id === 'string' && e.id.length && !['constructor','prototype','__proto__'].includes(e.id)));
  valid(new Set(entries.map(e => e.id)).size === entries.length);
}

/** Only the explicit model sync flow may transfer these fields.
 * Rebuild secret indicators and discard unreferenced credentials on both paths. */
export function config(input: Config): Config {
  const { keys, endpoints, models, defaultModelId, features, prompts, translationApis = [],
    translationEngine, selectionTranslationEngine, cards } = input;
  valid(keys && typeof keys === 'object' && !Array.isArray(keys) && Object.values(keys).every(k => typeof k === 'string'));
  for (const entries of [endpoints, models, prompts, translationApis, cards ?? []]) {
    valid(Array.isArray(entries)); unique(entries);
  }
  valid(Array.isArray(features));
  const secrets: Record<string, string> = {};
  const urls = endpoints.map(e => {
    valid(typeof e.name === 'string' && typeof e.baseUrl === 'string' && !e.id.startsWith(API) && isModelProtocol(e.protocol));
    const normalized = endpointUrl(e.baseUrl);
    valid(isAcpProtocol(e.protocol) ? isValidAcpUrl(normalized) : !isNativeAcpUrl(normalized));
    secrets[e.id] = Object.hasOwn(keys, e.id) ? keys[e.id]! : '';
    return { id: e.id, name: e.name, protocol: e.protocol, presetId: e.presetId,
      baseUrl: normalized, hasKey: !!secrets[e.id] };
  });
  const services = translationApis.map(api => {
    valid(typeof api.name === 'string' && typeof api.kind === 'string' && api.options &&
      typeof api.options === 'object' && !Array.isArray(api.options) && Object.values(api.options).every(v => typeof v === 'string'));
    const key = API + api.id;
    secrets[key] = Object.hasOwn(keys, key) ? keys[key]! : '';
    return { id: api.id, name: api.name, kind: api.kind, options: api.options, hasSecret: !!secrets[key] };
  });
  for (const m of models) {
    valid(typeof m.label === 'string' && typeof m.modelId === 'string' && m.modelId.trim() && endpoints.some(e => e.id === m.endpointId));
    valid(!m.protocolOverride || isModelProtocol(m.protocolOverride));
    valid(!modelProblems(m).length);
  }
  for (const id of [defaultModelId, ...features.map(f => f.modelId),
    selectionTranslationEngine?.kind === 'llm' ? selectionTranslationEngine.modelId : null])
    valid(!id || models.some(m => m.id === id));
  for (const engine of [translationEngine, selectionTranslationEngine])
    if (engine?.kind === 'machine') valid(services.some(api => api.id === engine.apiId));
  valid(prompts.every(p => typeof p.text === 'string' && typeof p.name === 'string'));
  valid(!cards || cards.every(c => typeof c.prompt === 'string' && typeof c.name === 'string'));
  return { endpoints: urls, models, features, prompts, defaultModelId, translationApis: services,
    translationEngine, selectionTranslationEngine, keys: secrets, cards };
}

export function localConfig(record?: Stored, template?: { cards: OverviewCardDef[] }): Config {
  const view = record?.view;
  return config({ endpoints: [], models: [], features: [], prompts: [], defaultModelId: null,
    translationApis: [], ...view, keys: record?.keys ?? {}, cards: template?.cards });
}

export function stored(c: Config, previous: SettingsView): Stored {
  const { keys, cards: _cards, ...view } = c;
  return { keys, view: { ...previous, ...view, revision: crypto.randomUUID() } };
}

export const empty = (c: Config) => !c.endpoints.length && !c.translationApis.length &&
  !c.prompts.length && !c.cards?.length && !c.features.length;
export const summary = (c: Config) => ({
  models: c.models.length, apis: c.translationApis.length,
  hosts: [...new Set(c.endpoints.map(e => new URL(e.baseUrl).host))], empty: empty(c),
});

const omitId = <T extends { id: string }>({ id: _id, ...fields }: T) => fields;
const endpointIdentity = (c: Config, id: string) => {
  const e = c.endpoints.find(x => x.id === id)!;
  return stable([e.baseUrl, e.protocol, c.keys[id]]);
};
const serviceIdentity = (c: Config, id: string) => {
  const a = c.translationApis.find(x => x.id === id)!;
  return stable([a.kind, a.options, c.keys[API + id]]);
};
const modelIdentity = (c: Config, id: string) => {
  const m = c.models.find(x => x.id === id)!;
  return stable([endpointIdentity(c, m.endpointId), m.modelId.trim(), m.protocolOverride ?? c.endpoints.find(e => e.id === m.endpointId)?.protocol]);
};

/** Independent devices often assign different UUIDs to identical connections. */
export function semantic(c: Config) {
  const model = (id: string | null) => id ? modelIdentity(c, id) : null;
  const engine = (e: Config['selectionTranslationEngine'] | Config['translationEngine']) => e?.kind === 'machine' ? serviceIdentity(c, e.apiId)
    : e?.kind === 'llm' && 'modelId' in e ? model(e.modelId) : e?.kind;
  const sorted = (values: unknown[]) => values.map(stable).sort();
  return stable({
    endpoints: sorted(c.endpoints.map(e => [endpointIdentity(c, e.id), e.name])),
    models: sorted(c.models.map(m => ({ ...omitId(m), endpointId: endpointIdentity(c, m.endpointId) }))),
    services: sorted(c.translationApis.map(a => [serviceIdentity(c, a.id), a.name])),
    prompts: sorted(c.prompts.map(omitId)), cards: c.cards,
    defaultModel: model(c.defaultModelId), translation: engine(c.translationEngine), selection: engine(c.selectionTranslationEngine),
    features: sorted(c.features.map(f => ({ ...f, modelId: model(f.modelId),
      activeProfileId: c.prompts.find(p => p.id === f.activeProfileId)?.text ?? f.activeProfileId }))),
  });
}

function freeId(list: readonly {id: string}[], id: string) {
  return list.some(item => item.id === id) ? crypto.randomUUID() : id;
}
function freeName(names: string[], name: string) {
  let candidate = name;
  for (let i = 1; names.includes(candidate); i++) candidate = name + '（' + i + '）';
  return candidate;
}

/** Local defaults and routing win in a union. A key never migrates between
 * addresses, even if both devices independently used the same endpoint id. */
export function combine(local: Config, remote: Config): Config {
  if (empty(local)) return remote;
  const endpoints = [...local.endpoints], models = [...local.models], keys = { ...local.keys };
  const translationApis = [...local.translationApis], prompts = [...local.prompts], cards = [...local.cards ?? []];
  const remap = new Map<string, string>();
  // A provider cannot contain two entries for the same protocol and model
  // identifier. Split the provider if manual limits/capabilities disagree.
  const settings = (m: Config['models'][number]) => stable({ ...omitId(m), endpointId: undefined, label: undefined });
  const compatible = (localId: string, remoteId: string) => remote.models.filter(m => m.endpointId === remoteId).every(m => {
    const other = local.models.find(l => l.endpointId === localId && modelIdentity(local, l.id) === modelIdentity(remote, m.id));
    return !other || settings(other) === settings(m);
  });
  for (const e of remote.endpoints) {
    const same = local.endpoints.find(l => endpointIdentity(local, l.id) === endpointIdentity(remote, e.id) && compatible(l.id, e.id));
    const id = same?.id ?? freeId(endpoints, e.id);
    remap.set(e.id, id);
    if (same) continue;
    endpoints.push({ ...e, id, name: freeName(endpoints.map(x => x.name), e.name) });
    keys[id] = remote.keys[e.id]!;
  }
  for (const m of remote.models) {
    if (local.models.some(l => l.endpointId === remap.get(m.endpointId) && modelIdentity(local, l.id) === modelIdentity(remote, m.id))) continue;
    models.push({ ...m, endpointId: remap.get(m.endpointId)!, id: freeId(models, m.id),
      label: freeName(models.map(x => x.label), m.label || m.modelId) });
  }
  for (const a of remote.translationApis) {
    if (local.translationApis.some(l => serviceIdentity(local, l.id) === serviceIdentity(remote, a.id))) continue;
    const id = freeId(translationApis, a.id);
    translationApis.push({ ...a, id, name: freeName(translationApis.map(x => x.name), a.name) });
    keys[API + id] = remote.keys[API + a.id]!;
  }
  for (const p of remote.prompts) {
    if (prompts.some(l => l.feature === p.feature && l.text === p.text)) continue;
    prompts.push({ ...p, id: freeId(prompts, p.id), name: freeName(prompts.map(x => x.name), p.name) });
  }
  for (const card of remote.cards ?? []) {
    if (cards.some(l => stable(omitId(l)) === stable(omitId(card)))) continue;
    const id = freeId(cards, card.id);
    cards.push({ ...card, id, builtIn: card.builtIn && id === card.id, name: freeName(cards.map(x => x.name), card.name) });
  }
  return config({ ...local, endpoints, models, keys, translationApis, prompts, cards: cards.length ? cards : undefined });
}
