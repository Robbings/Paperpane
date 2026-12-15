import { MODEL_EDIT, MODEL_KEY, MODEL_LINK, readSession, rememberSession } from '@/data/model-edits';
import { emptySettings } from '@/data/model-defaults';
import { ConnectionStore, checkTarget, value, type SyncTarget, type TransferConnections } from '../settings';
import { DavError, WebDavClient } from '../webdav-client';
import { stable } from '../merge';
import { config, localConfig, stored, empty, semantic, MODELS, TEMPLATE, combine, summary, type Config, type Stored } from './config';
import { derive, isPlain, parsePlain, plaintext, passwordKey, seal, sessionKey, parseEnvelope, unseal, type Derive } from './crypto';
import { ModelRemote, changed, digest } from './remote';

type Phase = 'off' | 'locked' | 'ready' | 'review' | 'retry' | 'pending';
interface Link {
  phase: Phase;
  plain?: boolean;
  id?: string;
  sequence?: number;
  remote?: string;
  local?: string;
  edit?: string;
  trusted?: boolean;
  retryAt?: number;
  incomingOnly?: boolean;
}
export type Decision = 'both' | 'local' | 'remote';
export type Preview = { incomingOnly?: boolean; local: ReturnType<typeof summary>; cloud: ReturnType<typeof summary>; token: string };
export type Command =
  | { type: 'inspect' | 'sync' | 'disable' | 'review' }
  | { type: 'acceptPlain'; expected: string }
  | { type: 'choose'; decision: Decision; token: string }
  | { type: 'create' | 'unlock' | 'change' | 'reset'; password: string; old?: string; trust: boolean; expected?: string };
export interface Result { phase: Phase; plain?: boolean; preview?: Preview; expected?: string; trusted?: boolean }
type Target = SyncTarget & { signal: AbortSignal };
type Snapshot = { record?: Stored; template?: { cards: NonNullable<Config['cards']> }; edit?: string; link?: Link; key?: CryptoKey };

function announce(channel: string, data: unknown) {
  const bc = new BroadcastChannel(channel);
  bc.postMessage(data);
  bc.close();
}

async function snapshot(store: IDBObjectStore): Promise<Snapshot> {
  const [record, template, edit, link, key] = await Promise.all([
    value<Stored>(store, MODELS), value<Snapshot['template']>(store, TEMPLATE), value<string>(store, MODEL_EDIT),
    value<Link>(store, MODEL_LINK), value<CryptoKey>(store, MODEL_KEY),
  ]);
  return { record, template, edit, link, key };
}
function unchanged(before: Snapshot, now: Snapshot) {
  if (now.edit !== before.edit || now.record?.view.revision !== before.record?.view.revision ||
    stable(now.template) !== stable(before.template) || stable(now.link) !== stable(before.link)) throw changed();
}

export class ModelVault extends ConnectionStore {
  private async snapshot() { return snapshot((await this.open()).transaction('meta').objectStore('meta')); }

  async modelStatus(): Promise<Result> {
    const link = await this.raw<Link>(MODEL_LINK);
    if (!link) return { phase: 'off' };
    if (link.id && !link.plain && !link.trusted && (await readSession())?.id !== link.id) return { phase: 'locked' };
    const pending = link.phase === 'ready' && link.edit !== await this.raw<string>(MODEL_EDIT);
    return { phase: pending ? 'pending' : link.phase, trusted: link.trusted, plain: link.plain };
  }

  private async commit(target: Target, before: Snapshot, link: Link, key?: CryptoKey, apply?: Config) {
    await this.update(async store => {
      const [view, current] = await Promise.all([value<TransferConnections>(store, 'transfer-connections'), snapshot(store)]);
      checkTarget(view, target);
      unchanged(before, current);
      return {
        [MODEL_LINK]: link, [MODEL_KEY]: key,
        ...(apply && {
          [MODELS]: stored(apply, current.record?.view ?? emptySettings),
          [TEMPLATE]: apply.cards ? { cards: apply.cards } : undefined,
        }),
      };
    }, MODEL_LINK);
    if (apply) {
      announce('paperpane-model-settings', 'saved');
      announce('paperpane-ai', { type: 'overview-template' });
    }
  }

  async perform(target: Target, command: Command, client?: WebDavClient, kdf: Derive = derive): Promise<Result> {
    const run = async () => {
      const session = await this.session();
      if (session.generation !== target.generation) throw changed();
      const before = await this.snapshot();
      const link = before.link;
      const lock = async (phase: 'locked' | 'off', plain = false) => {
        await this.commit(target, before, { phase, plain });
        await rememberSession();
        return { phase, plain };
      };
      if (command.type === 'disable') return lock('off');
      if (command.type === 'sync' && (!link?.id || link.phase === 'review' || (link.retryAt ?? 0) > Date.now()))
        return { phase: link?.phase ?? 'off' };
      const remote = new ModelRemote(client ?? new WebDavClient(session.connection), target.signal);
      const raw = await remote.current();
      const hash = raw === undefined ? undefined : await digest(raw);
      const plain = raw !== undefined && isPlain(raw);
      if (command.type === 'inspect') {
        if (!link?.id && raw !== undefined && link?.phase !== 'locked') await this.commit(target, before, { phase: 'locked', plain });
        if (raw === undefined && (link?.id || link?.phase === 'locked')) throw new Error('云端模型配置缺失，请核对同步目录');
        return { phase: raw === undefined ? 'off' as const : 'locked' as const, expected: hash, plain };
      }
      const check = async () => {
        await this.check(target);
        unchanged(before, await this.snapshot());
        target.signal.throwIfAborted();
      };
      if (command.type === 'reset' || command.type === 'change' || command.type === 'create') {
        if (command.type === 'create' ? raw !== undefined : !hash || hash !== command.expected) throw changed();
        let payload: Config | null = null;
        if (command.type === 'create') payload = localConfig(before.record, before.template);
        if (command.type === 'change') {
          let data: unknown;
          if (plain) data = parsePlain(raw!).payload;
          else {
            const old = parseEnvelope(raw!);
            const previous = await passwordKey(command.old ?? '', target.signal, kdf, old);
            data = await unseal(old, previous.key);
          }
          payload = data === null ? null : config(data as Config);
        }
        // Only the exact empty string means plaintext. Never trim passwords.
        const unlocked = command.password === '' ? undefined : await passwordKey(command.password, target.signal, kdf);
        const id = unlocked?.header.id ?? crypto.randomUUID();
        const text = unlocked ? await seal(unlocked.header, unlocked.key, 1, payload) : plaintext(id, 1, payload);
        await remote.replace(raw, text, check);
        // Reset leaves the new vault empty. Neither this device nor another
        // device with the former key may silently repopulate it.
        if (!payload) return lock('locked', !unlocked);
        const local = localConfig(before.record, before.template);
        const phase = semantic(local) === semantic(payload) ? 'ready' as const : 'review' as const;
        const trusted = !!unlocked && command.trust;
        const next = { phase, id, plain: !unlocked, sequence: 1, remote: await digest(text),
          edit: before.edit, local: await digest(stable(local)), trusted };
        await this.commit(target, before, next, trusted ? unlocked?.key : undefined);
        await rememberSession(!unlocked || trusted ? undefined : { generation: session.generation, id, secret: unlocked.session });
        announce('paperpane-transfer', { key: MODEL_LINK });
        return { phase, trusted, plain: !unlocked };
      }

      if (raw === undefined || !hash) throw new Error('云端模型配置缺失，请核对同步目录');
      if (command.type === 'acceptPlain' && (!plain || command.expected !== hash)) throw changed();
      if (command.type === 'unlock' && plain) throw changed();
      const envelope = plain ? parsePlain(raw) : parseEnvelope(raw);
      const unlock = command.type === 'unlock' && 'wrapped' in envelope ? await passwordKey(command.password, target.signal, kdf, envelope) : undefined;
      const trusted = !plain && (command.type === 'unlock' ? command.trust : link?.trusted);
      const cached = !plain && !unlock && !trusted ? await readSession() : undefined;
      const key = unlock?.key ?? (trusted ? before.key :
        cached?.generation === session.generation && cached.id === envelope.id ? await sessionKey(cached.secret) : undefined);
      // A remote format change can never opt another device into plaintext.
      const joining = !!unlock || command.type === 'acceptPlain';
      if ((!plain && !key) || (!joining && (link?.id !== envelope.id || plain !== !!link.plain)))
        return { ...await lock('locked', plain), expected: hash };
      if (link?.id === envelope.id && (envelope.sequence < link.sequence! ||
        (link.sequence === envelope.sequence && link.remote !== hash))) throw new Error('云端配置版本回退，请检查 WebDAV');
      const local = localConfig(before.record, before.template);
      const data = 'wrapped' in envelope ? await unseal(envelope, key!) : envelope.payload;
      const cloud = data === null ? localConfig() : config(data);
      const here = await digest(stable(local));
      const token = hash + '.' + here;
      const decision = command.type === 'choose' ? command.decision : undefined;
      if (command.type === 'choose' && command.token !== token) throw changed();
      const same = semantic(local) === semantic(cloud);
      const base = link?.id === envelope.id && link.phase !== 'review';
      const localOnly = base && link?.remote === hash && link.local !== here;
      const cloudOnly = base && link?.remote !== hash && link?.local === here;
      let phase: Phase = 'ready';
      let apply: Config | undefined, publish: Config | undefined;
      if (!same) {
        if (decision === 'both') {
          apply = combine(local, cloud);
          if (semantic(apply) !== semantic(cloud)) publish = apply;
        } else if (decision === 'remote') apply = cloud;
        else if (decision === 'local' || localOnly) publish = local;
        else if (!plain && cloudOnly && safeToApply(local, cloud)) apply = cloud;
        else phase = 'review';
      }
      let sequence = envelope.sequence, latest = hash;
      if (publish) {
        sequence++;
        const text = 'wrapped' in envelope ? await seal(envelope, key!, sequence, publish) : plaintext(envelope.id, sequence, publish);
        await remote.replace(raw, text, check);
        latest = await digest(text);
      }
      const incomingOnly = phase === 'review' && (cloudOnly || (link?.incomingOnly && link.local === here));
      const next: Link = { phase, plain, id: envelope.id, sequence, remote: latest, edit: before.edit, incomingOnly,
        local: apply ? await digest(stable(apply)) : here, trusted };
      if (apply || joining || stable(next) !== stable(link)) await this.commit(target, before, next, trusted ? key : undefined, apply);
      if (joining) {
        await rememberSession(!unlock || trusted ? undefined : { generation: session.generation, id: envelope.id, secret: unlock.session });
        announce('paperpane-transfer', { key: MODEL_LINK });
      }
      return { phase, trusted, plain, preview: phase === 'review' ? { local: summary(local), cloud: summary(cloud), token, incomingOnly } : undefined };
    };
    const execute = async (): Promise<Result> => {
      try { return await run(); }
      catch (error) {
        if (command.type !== 'sync' || target.signal.aborted) throw error;
        const link = await this.raw<Link>(MODEL_LINK);
        if (!link?.id) throw error;
        const retryAt = error instanceof DavError ? error.retryAt : undefined;
        await this.saveSync(target, { [MODEL_LINK]: { ...link, phase: 'retry', retryAt } });
        announce('paperpane-transfer', { key: MODEL_LINK });
        return { phase: 'retry' };
      }
    };
    return globalThis.navigator?.locks ? navigator.locks.request('paperpane-models', { signal: target.signal }, execute) : execute();
  }
}

// Receiving a new destination, credential or routing policy requires review
// before the reader can send paper content or incur usage charges.
function safeToApply(a: Config, b: Config) {
  const policy = (c: Config) => [c.endpoints, c.keys, c.translationApis, c.defaultModelId, c.features,
    c.translationEngine, c.selectionTranslationEngine, c.models.map(m => [m.id, m.endpointId, m.modelId, m.protocolOverride])];
  return stable(policy(a)) === stable(policy(b)) && !empty(b);
}
