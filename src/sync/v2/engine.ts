import type { TransferSnapshot } from '@/contracts/transfer';
import { SYNC_EDIT } from '@/data/sync-edits';
import { LocalEdit, PURGED_KEY, TransferStore } from '@/data/transfer-store';
import type { MergeVersion } from '../merge';
import { canonical, flatten, inflate, syncSnapshot, type SyncManifest } from '../manifest';
import { ConnectionStore, PENDING, SYNC_STATUS, type PdfMode, type SyncState, type SyncTarget } from '../settings';
import { versionRows } from '../versions';
import { DavError, WebDavClient, syncError } from '../webdav-client';
import { loadAutomerge, type AutomergeApi } from './automerge';
import { migrateFromV1 } from './migrate';
import { ChangeLog, STATE, type State, type SyncContext } from './log';
import { filePlan, transferFiles, RECEIPTS, type Receipts } from './attachments';
import { capture, decode, encode, read, recordPositions, settleConflicts, stored, tombstoneKey, tombstones } from './entries';

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  versions: number;
  files: number;
  docBytes: number;
  failedFiles: number;
  pending: boolean;
  backup?: string;
}

interface Options {
  store?: TransferStore;
  connections?: ConnectionStore;
  client?: WebDavClient;
  job?: string;
  generation?: string;
  automatic?: boolean;
  verifyFiles?: boolean;
}

type Doc = Record<string, unknown>;
type Progress = (message: string) => Promise<void>;

async function reconcile(check: () => Promise<void>, A: AutomergeApi, remote: Doc, previousHeads: string[], state: State, snapshot: TransferSnapshot, purged: string[], received: boolean) {
  const joining = !previousHeads.length && !!A.getHeads(remote).length;
  const baseHeads = joining ? A.getHeads(remote) : previousHeads;
  const base = state.captured ? new Map(state.captured) : read(A, A.view(remote, baseHeads));
  const recordsHere = flatten(snapshot);
  const local = encode(recordsHere, []);
  await check();
  const versions: MergeVersion[] = state.pendingVersions ?? [];

  // Attribute offline edits to the last applied frontier, even though we
  // already fetched newer cloud data. This preserves real concurrency.
  let doc = A.changeAt(remote, baseHeads, draft => {
    versions.push(...capture(A, draft, local, base, joining));
    if (!purged.length) return;
    for (const [record, positions] of recordPositions(Object.keys(draft), purged)) {
      // A later reimport supersedes the queued deletion of this identity.
      if (Object.hasOwn(recordsHere, record)) continue;
      for (const key of positions) delete draft[key];
      draft[tombstoneKey(record)] = new A.ImmutableString('=' + JSON.stringify(new Date().toISOString()));
    }
  }).newDoc;
  await check();

  const remove: string[] = [], revive: string[] = [];
  const keys = Object.keys(doc);
  for (const [record, positions] of recordPositions(keys, tombstones(keys))) {
    if (!positions.length) remove.push(record);
    else if (Object.hasOwn(recordsHere, record)) revive.push(record);
  }
  // Only a new branch (or an unfinished pre-upgrade capture) can introduce
  // concurrent register writes. Skip the per-field WASM calls for local edits.
  const settled = received || !state.pdfs || state.captured ? settleConflicts(A, doc) : { versions: [], resolved: new Map() };
  versions.push(...settled.versions);
  const records = Object.fromEntries(versionRows(versions, new Date().toISOString()).map(row => [
    ['paperpane', 'meta', row.key].map(encodeURIComponent).join('/'), row,
  ]));
  // Keep alternatives in the same published change as the resolution. A
  // fresh device can recover them without waiting for another sync round.
  if (revive.length || settled.resolved.size || versions.length) {
    doc = A.change(doc, draft => {
      for (const [key, leaf] of settled.resolved) draft[key] = stored(A, leaf);
      for (const [record, positions] of recordPositions(local.keys(), revive)) {
        delete draft[tombstoneKey(record)];
        for (const key of positions) draft[key] = stored(A, local.get(key)!);
      }
      for (const [key, leaf] of encode(records, [])) if (!(key in draft)) draft[key] = stored(A, leaf);
    });
  }
  return { doc, remove, versions: Object.keys(records).length, joining, local };
}

function retry(previous: SyncState, retryAfter?: number) {
  const failures = (previous.failures ?? 0) + 1;
  const delay = Math.min(300_000, 5_000 * 2 ** Math.min(failures - 1, 6));
  return { failures, retryAfter, retryAt: Math.max(Date.now() + delay, retryAfter ?? 0) };
}

async function syncLibrary(
  context: SyncContext, store: TransferStore, pdfs: PdfMode, previous: SyncState, progress: Progress, report: SyncReport, verifyFiles: boolean,
) {
  const { connections, target, client, source } = context;
  const saved = await connections.raw<State>(STATE);
  const state: State = saved?.where === source ? saved : { where: source, doc: new Uint8Array(), seen: [], queue: [], awaitingFirstRestore: true };
  const log = new ChangeLog(context, state);
  await log.discover();
  const done = async (edit: string | undefined, status: SyncState) => {
    report.files = log.count;
    report.docBytes = state.doc.length;
    Object.assign(report, log.report);
    report.pending = await connections.finish(target, { lastSuccess: previous.lastSuccess, ...status }, edit);
  };

  // Idle checks need neither a whole-library transaction nor a WASM load.
  if (!verifyFiles && state.migrated && state.pdfs === pdfs && previous.phase === 'success' && log.unchanged && !log.frontierChanged && !state.captured) {
    await done(previous.verifiedEdit, { phase: 'success' });
    return;
  }

  const A = await loadAutomerge();
  const applied: Doc = state.doc.length ? A.load(state.doc) : A.init();
  const previousHeads = A.getHeads(applied);
  const remote = await log.pull(A, applied);
  const remoteHeads = A.getHeads(remote);
  await log.prepare();
  const savedFiles = await connections.raw<Receipts>(RECEIPTS);
  const receipts = new Set(savedFiles?.source === source ? savedFiles.ids : []);
  if (!state.migrated) {
    const result = await migrateFromV1(client, store, source, target, connections);
    report.backup = result.backup;
    state.migrated = true;
    // A retry must not merge the old manifest twice.
    for (const id of result.files ?? []) receipts.add(id);
    await connections.saveSync(target, { [STATE]: state, [RECEIPTS]: { source, ids: [...receipts] } });
  }

  const edit = await connections.raw<string>(SYNC_EDIT);
  // Never apply a previous library's pending deletions on first joining another account.
  const purged = state.awaitingFirstRestore ? [] : await connections.raw<string[]>(PURGED_KEY) ?? [];
  // Synchronous WASM and JS stages can't handle abort messages. Return to
  // the event loop and check the persisted revocation between stages.
  const check = () => connections.check(target);
  const snapshot = canonical(syncSnapshot(await store.snapshot(true)));
  await check();
  const merged = await reconcile(check, A, remote, previousHeads, state, snapshot, purged, log.report.downloaded > 0);
  await check();
  report.versions = merged.versions;
  let doc = merged.doc;
  const { records, assets } = decode(read(A, doc));
  const plan = filePlan(records, assets, snapshot.assets, pdfs, receipts, verifyFiles);
  if (plan.obsolete.length || plan.ready.length) {
    doc = A.change(doc, draft => {
      for (const [key, leaf] of encode({}, plan.ready)) draft[key] = stored(A, leaf);
      for (const key of encode({}, plan.obsolete).keys()) delete draft[key];
    });
  }
  await check();
  await log.append(A, doc, remoteHeads);
  await check();
  delete state.captured;
  delete state.pendingVersions;
  state.pdfs = pdfs;
  state.doc = A.save(doc);
  const manifest: SyncManifest = {
    format: 'paperpane-sync', version: 3, generation: crypto.randomUUID(), createdAt: new Date().toISOString(),
    records, assets: [],
  };
  const persist = () => connections.saveSync(target, { [STATE]: log.snapshot(state.doc), [RECEIPTS]: undefined });
  const flush = async () => {
    if (log.unchanged) return;
    await log.flush();
    await persist();
  };
  // Commit the library and retry queue atomically. No remote publication can
  // run ahead of a failed IndexedDB restore or a late edit / account switch.
  if (merged.joining && merged.local.size) {
    // Record which pre-existing local values were preserved as alternatives.
    // If the first restore fails, edits made *after* it are ordinary edits.
    await connections.saveSync(target, { [STATE]: { ...log.snapshot(state.doc), captured: [...merged.local] } });
  }
  // Cleared in the same transaction as the old purge queue, even after a retry.
  delete state.awaitingFirstRestore;
  await check();
  await store.restore(inflate(manifest, snapshot), snapshot, undefined, {
    [STATE]: log.snapshot(state.doc), [RECEIPTS]: undefined, [PURGED_KEY]: [], 'transfer-sync-source': source,
  }, merged.remove, { ...target, edit, remoteFiles: plan.remoteFiles });
  await flush();

  // A broken PDF need not put fresh notes on the attachment retry clock.
  if (!verifyFiles && plan.tasks.length && previous.phase === 'partial' && previous.pending &&
    (previous.blocked || (previous.retryAt && previous.retryAt > Date.now()))) {
    report.failedFiles = plan.tasks.length;
    await done(edit, { ...previous, failedFiles: plan.tasks.length });
    return;
  }
  const files = await transferFiles(context, log, store, source, edit, plan.tasks, (completed, total) =>
    progress(`附件 ${completed}/${total}`));
  report.failedFiles = files.failed;
  if (files.confirmed.length && !files.paused) {
    // Keep legacy V2 readers compatible: descriptors are only published
    // after the corresponding immutable assets have passed read-back.
    const before = A.getHeads(doc);
    doc = A.change(doc, draft => {
      for (const [key, leaf] of encode({}, files.confirmed)) draft[key] = stored(A, leaf);
    });
    await log.append(A, doc, before);
    state.doc = A.save(doc);
    await persist();
    await flush();
  }
  await done(edit, files.failed
    ? { phase: 'partial', failedFiles: files.failed, message: files.firstError, ...(files.blocked ? { blocked: true, retryAfter: files.retryAt } : retry(previous, files.retryAt)) }
    : { phase: 'success' });
}

export async function synchronizeV2(signal: AbortSignal, options: Options = {}): Promise<SyncReport> {
  const store = options.store ?? new TransferStore(), connections = options.connections ?? new ConnectionStore();
  const run = async () => {
    const session = await connections.session();
    const generation = options.generation ?? session.generation;
    if (generation !== session.generation || (options.automatic && !session.automatic)) throw new Error('同步设置已更改');
    const target: SyncTarget & { signal: AbortSignal } = { generation, signal, job: options.job };
    const previous = await connections.status();
    const report: SyncReport = { uploaded: 0, downloaded: 0, versions: 0, files: 0, docBytes: 0, failedFiles: 0, pending: false };
    const progress = (message: string) => connections.saveSync(target, {
      [SYNC_STATUS]: { phase: 'running', lastSuccess: previous.lastSuccess, message, job: options.job },
    });
    try {
      await progress('正在同步…');
      const client = options.client ?? new WebDavClient(session.connection);
      const source = client.base.href + '|' + session.connection.username;
      await syncLibrary({ connections, target, client, source, automatic: options.automatic }, store, session.pdfs, previous, progress, report, !!options.verifyFiles);
      return report;
    } catch (error) {
      const common = { lastSuccess: previous.lastSuccess };
      const blocked = error instanceof DavError && [401, 403, 413, 507].includes(error.status);
      const failure: SyncState = signal.aborted ? { ...common, phase: 'idle', message: '同步已取消' }
        : error instanceof LocalEdit ? { ...common, ...PENDING }
        : { ...common, phase: 'failed', message: syncError(error), ...(blocked ? { blocked } : retry(previous, error instanceof DavError ? error.retryAt : undefined)) };
      // Aborting a task still clears its busy flag. A different account must
      // never inherit even the previous account's failure status.
      await connections.saveSync({ generation, job: target.job }, { [SYNC_STATUS]: failure }).catch(() => {});
      if (error instanceof LocalEdit && !signal.aborted) return { ...report, pending: true };
      throw error;
    }
  };
  try {
    if (globalThis.navigator?.locks) return await navigator.locks.request('paperpane-sync', { signal }, run);
    return await run();
  } finally {
    if (!options.store) await store.close();
    if (!options.connections) await connections.close();
  }
}
export type { AutomergeApi };
