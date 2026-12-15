import type { TransferAsset } from '@/contracts/transfer';
import { SYNC_EDIT } from '@/data/sync-edits';
import { LocalEdit, type TransferStore } from '@/data/transfer-store';
import { sha256 } from '@/transfer/backup';
import { assetPath, imageReferences } from '@/transfer/assets';
import type { EntityMap } from '../merge';
import { fetchVerifiedFile, FileChecksumError, verifiedBytes, withFileLock, type FileDescription } from '../files';
import type { PdfMode } from '../settings';
import { DavError, syncError } from '../webdav-client';
import type { ChangeLog, SyncContext } from './log';

/** A small, durable upload receipt list, separate from the potentially large
 * Automerge document. Cleared atomically when the descriptors are queued. */
export const RECEIPTS = 'transfer-sync-files';
export interface Receipts { source: string; ids: string[] }

interface FileTask {
  file: FileDescription;
  label: string;
  local?: TransferAsset;
  published: boolean;
  check?: boolean;
  waiting?: boolean;
}

/** Only a current reference (including note history and saved versions)
 * authorizes a transfer. A historical asset entry alone is not a reference. */
export function filePlan(
  records: EntityMap, assets: FileDescription[], localFiles: TransferAsset[], mode: PdfMode,
  receipts: Set<string>, verifyFiles: boolean,
) {
  const needed = new Map<string, FileTask>();
  const published = new Map(assets.map(file => [file.id, file]));
  const local = new Map(localFiles.map(file => [file.id, file]));
  const plan = (id: string, hash: string, label: string, image: boolean, createdAt?: string) => {
    if (!/^[a-f0-9]{64}$/.test(hash) || id !== (image ? 'note-image:' : '') + hash) throw new Error('附件标识无效');
    const remote = published.get(id);
    if (remote && (remote.database !== 'paperpane' || remote.sha256 !== hash)) throw new Error('云端附件信息不匹配');
    const here = local.get(id);
    const file: FileDescription = {
      id, sha256: hash, database: 'paperpane', mimeType: image ? 'image/png' : 'application/pdf',
      createdAt: here?.createdAt ?? remote?.createdAt ?? createdAt ?? new Date().toISOString(),
    };
    needed.set(id, { file, label, local: here, published: !!remote });
  };
  for (const hash of imageReferences(records)) plan('note-image:' + hash, hash, '笔记图片', true);
  for (const [key, row] of Object.entries(records)) {
    if (!key.startsWith('paperpane/documents/') || row.syncScope !== 'record-and-file') continue;
    const file = row.file as { assetId: string; sha256: string } | undefined;
    if (file) plan(file.assetId, file.sha256, String(row.title ?? 'PDF'), false, row.createdAt as string);
  }
  const remoteFiles = new Set<string>();
  const tasks: FileTask[] = [], ready: FileDescription[] = [];
  for (const task of needed.values()) {
    if (!task.published && receipts.has(task.file.id)) {
      ready.push(task.file);
      task.published = true;
    }
    const lazy = !task.local && task.file.mimeType === 'application/pdf' && mode === 'on-demand';
    if (task.published && task.file.mimeType === 'application/pdf') remoteFiles.add(task.file.id);
    if (task.published && (task.local || lazy)) {
      if (verifyFiles) tasks.push({ ...task, check: true });
    } else tasks.push({ ...task, waiting: lazy });
  }
  return { tasks, ready, remoteFiles, obsolete: assets.filter(file => !needed.has(file.id)) };
}

export interface FileResult {
  confirmed: FileDescription[];
  failed: number;
  firstError?: string;
  retryAt?: number;
  paused?: boolean;
  blocked?: boolean;
}

/** Records have committed before this stage. One broken file must not roll
 * back the library, and each successful download survives a worker restart. */
export async function transferFiles(
  context: SyncContext, log: ChangeLog, store: TransferStore, source: string, edit: string | undefined,
  tasks: FileTask[], progress: (completed: number, total: number) => Promise<void>,
): Promise<FileResult> {
  const { client, target, connections } = context;
  const { signal } = target;
  const result: FileResult = { confirmed: [], failed: 0 };
  if (!tasks.length) return result;
  let existing = new Set<string>();
  if (tasks.some(task => task.local || task.check)) {
    try {
      existing = new Set(await client.names('paperpane/assets', signal));
    } catch (error) {
      if (!(error instanceof DavError) || ![405, 501].includes(error.status)) {
        signal.throwIfAborted();
        return {
          confirmed: [], failed: tasks.length, firstError: syncError(error),
          retryAt: error instanceof DavError ? error.retryAt : undefined,
          blocked: error instanceof DavError && [401, 403, 507].includes(error.status),
        };
      }
    }
  }

  const listed = (file: FileDescription) => existing.has(assetPath(file).slice('assets/'.length));
  tasks = tasks.filter(task => !task.check || !listed(task.file));
  if (!tasks.length) return result;
  await progress(0, tasks.length);

  const transfer = async ({ file, local, published, check, waiting }: FileTask) => {
    const path = 'paperpane/' + assetPath(file);
    if (waiting) throw new Error('等待原设备上传');
    if (check && await client.hasFile(path, signal)) return;
    if (check && !local) throw new Error('请在有原件的设备上同步');
    if (local) {
      // A previous PUT may have been cut short even if the name exists.
      // Never overwrite in response to a network failure or permission error.
      let upload = !listed(file);
      if (!upload) {
        try {
          await verifiedBytes(client, file, signal);
        } catch (error) {
          if (!(error instanceof FileChecksumError || (error instanceof DavError && error.status === 404))) throw error;
          upload = true;
        }
      }
      if (upload) {
        if (await sha256(new Uint8Array(await local.blob.arrayBuffer())) !== file.sha256) throw new Error('本机附件校验失败');
        await log.write(path, local.blob);
        await verifiedBytes(client, file, signal);
      }
    } else {
      await withFileLock(file.id, signal, async () => {
        // The reader or an export may have won the same download since planning.
        if (await store.files.has(file.id)) return;
        const downloaded = await fetchVerifiedFile(client, file, signal);
        await store.installFile(downloaded, target, source, edit);
      });
    }
    if (!published) result.confirmed.push(file);
  };

  // Small batches keep peak memory bounded. Wait for the entire batch on
  // cancellation so a later job cannot race a leftover download.
  let lastProgress = Date.now();
  let checkEditsAt = lastProgress + 12_000;
  for (let i = 0; i < tasks.length;) {
    signal.throwIfAborted();
    const before = result.confirmed.length;
    const batch = tasks.slice(i, i + 2);
    const settled = await Promise.allSettled(batch.map(transfer));
    if (result.confirmed.length > before) {
      const receipts: Receipts = { source, ids: result.confirmed.map(file => file.id) };
      await connections.saveSync({ generation: target.generation, job: target.job }, { [RECEIPTS]: receipts });
    }
    signal.throwIfAborted();
    let pause = false;
    for (const [index, outcome] of settled.entries()) {
      if (outcome.status === 'fulfilled') continue;
      const error = outcome.reason;
      if (error instanceof LocalEdit) throw error;
      result.failed++;
      result.firstError ??= batch[index]!.label.slice(0, 40) + ' · ' + syncError(error);
      if (error instanceof DavError && ([401, 403, 429, 503, 507].includes(error.status) || error.retryAt)) {
        if ([401, 403, 507].includes(error.status)) result.blocked = true;
        if (error.retryAt) result.retryAt = Math.max(result.retryAt ?? 0, error.retryAt);
        pause = true;
      }
      if (error instanceof TypeError || error?.name === 'TimeoutError') pause = true;
    }
    i += batch.length;
    if (pause) {
      result.paused = true;
      result.failed += tasks.length - i;
      break;
    }
    // A large initial upload can take hours. Yield at a batch boundary so
    // edits don't have to wait for the entire queue. The confirmed receipts
    // above and the individual downloads have already committed.
    if (context.automatic && !result.failed && i < tasks.length && Date.now() >= checkEditsAt) {
      if (await connections.raw<string>(SYNC_EDIT) !== edit) throw new LocalEdit();
      checkEditsAt = Date.now() + 2_000;
    }
    if (Date.now() - lastProgress >= 500) {
      await progress(i, tasks.length);
      lastProgress = Date.now();
    }
  }
  return result;
}
