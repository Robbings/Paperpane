import type { TransferAsset } from '@/contracts/transfer';
import type { DocumentRecord } from '@/contracts/document';
import type { PaperDatabase } from '@/data/database';
import { TransferStore } from '@/data/transfer-store';
import { assetMime, assetPath } from '@/transfer/assets';
import { sha256 } from '@/transfer/backup';
import { responseBytes } from './engine';
import { ConnectionStore } from './settings';
import { WebDavClient, syncError } from './webdav-client';

export type FileDescription = Omit<TransferAsset, 'blob'>;

export function withFileLock<T>(hash: string, signal: AbortSignal, load: () => Promise<T>) {
  return globalThis.navigator?.locks
    ? navigator.locks.request('paperpane-file-' + hash, { signal }, load)
    : load();
}

export class FileChecksumError extends Error {}

export async function verifiedBytes(client: WebDavClient, file: FileDescription, signal: AbortSignal) {
  const response = await client.download('paperpane/' + assetPath(file), signal);
  const bytes = await responseBytes(response, 1024 * 1024 * 1024, signal);
  if ((await sha256(bytes)) !== file.sha256) throw new FileChecksumError('附件校验失败');
  return bytes;
}

export async function fetchVerifiedFile(client: WebDavClient, file: FileDescription, signal: AbortSignal): Promise<TransferAsset> {
  const bytes = await verifiedBytes(client, file, signal);
  return { ...file, blob: new Blob([bytes], { type: assetMime(file) }) };
}

/** Opening or exporting a cloud-only paper is an explicit request for this
 * PDF. Background indexing and metadata enrichment never invoke this path. */
export async function readSyncedFile(database: PaperDatabase, doc: DocumentRecord, signal = new AbortController().signal) {
  if (doc.file.availability !== 'remote') return database.readFile(doc);
  const load = async () => {
    const current = await database.getDocument(doc.id);
    if (current?.file.availability !== 'remote' || current.fileVersion !== doc.fileVersion) return database.readFile(doc);
    const connections = new ConnectionStore(), store = new TransferStore();
    try {
      const { connection, generation } = await connections.session();
      const client = new WebDavClient(connection);
      const source = client.base.href + '|' + connection.username;
      if (source !== await connections.raw('transfer-sync-source')) throw new Error('请先同步当前文献库');
      const { assetId: id, sha256 } = doc.file;
      if (!sha256 || !/^[a-f0-9]{64}$/.test(sha256) || sha256 !== id) throw new Error('文件标识无效');
      const file = await fetchVerifiedFile(client, { database: 'paperpane', id, sha256, createdAt: doc.createdAt }, signal);
      await store.installFile(file, { generation, signal }, source);
      return file.blob;
    } catch (error) {
      signal.throwIfAborted();
      throw new Error('PDF 下载失败，' + syncError(error));
    } finally {
      await Promise.all([connections.close(), store.close()]);
    }
  };
  return withFileLock(doc.file.assetId, signal, load);
}
