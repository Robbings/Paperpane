import type { TransferStore } from '@/data/transfer-store';
import { SYNC_EDIT } from '@/data/sync-edits';
import type { ConnectionStore, SyncTarget } from '../settings';
import { createBackup } from '@/transfer/backup';
import { uploadCloudBackup } from '../cloud-backup';
import { responseBytes, validate } from '../engine';
import { canonical, syncSnapshot, inflate, type SyncManifest } from '../manifest';
import { DavError, type WebDavClient } from '../webdav-client';

// 从第一版同步迁移，每台设备在每个服务器上只做一次：
//   1. 用过第一版的设备（或服务器上有第一版清单）先传一份只含记录的云备份；
//   2. 按第一版的方式把服务器上的 manifest.json 三方合并进本机，基准是本机上次第一版同步的结果；
//   3. 之后照常加入第二版的库，本机与库不同的值另存为版本。
// 第一版的 manifest.json 只读不改，旧版客户端仍能读到它。

export async function migrateFromV1(client: WebDavClient, store: TransferStore, where: string, target: SyncTarget & { signal: AbortSignal }, connections: ConnectionStore): Promise<{ backup?: string; files?: string[] }> {
  const { signal } = target;
  const baseline = await connections.raw<{ url: string; manifest: SyncManifest }>('transfer-sync-baseline');
  const base = baseline?.url === where ? baseline.manifest : undefined;
  let remote: SyncManifest | undefined;
  try {
    remote = JSON.parse(new TextDecoder().decode(await responseBytes(await client.download('paperpane/manifest.json', signal), 64 * 1024 * 1024, signal)));
    validate(remote!);
  } catch (e) {
    if (!(e instanceof DavError) || e.status !== 404) throw e;
  }
  if (!remote && !base) return {};

  // Records only: the PDFs are not changed by syncing, and a full backup could be gigabytes.
  const bytes = await createBackup(await store.snapshot(false));
  await connections.check(target);
  const backup = await uploadCloudBackup(client, bytes, signal);
  if (!remote) return { backup };

  const edit = await connections.raw<string>(SYNC_EDIT);
  const local = canonical(syncSnapshot(await store.snapshot(false)));
  // V1 and V2 share the same content-addressed assets. Carry over their
  // published identities, leaving download policy and validation to V2.
  const files = remote.assets.map(file => file.id);
  await store.restore(inflate(remote, local), base ? inflate(base, local) : undefined, undefined, undefined, [], {
    ...target, edit, remoteFiles: new Set(files),
  });
  return { backup, files };
}
