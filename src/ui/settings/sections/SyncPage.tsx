import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, ProgressBar, Segmented, Switch, TextField, toast } from '@/ui/components';
import { requestImportOrigin } from '@/document/permissions';
import { useSync } from '@/runtime/use-sync';
import { useTransfer } from '@/runtime/use-transfer';
import { cloudBackups, downloadCloudBackup, uploadCloudBackup } from '@/sync/cloud-backup';
import { requestSync } from '@/sync/triggers';
import { ConnectionStore, zoteroFileStorage, type PdfMode, type ZoteroFileStorage } from '@/sync/settings';
import { WebDavClient, syncError } from '@/sync/webdav-client';
import { ZoteroClient } from '@/zotero/client';
import { SettingGroup, SettingRow } from '../SettingRow';
import { sinceText } from '../StatusLine';
import { SyncConflicts } from '../SyncConflicts';
import { SyncTrash } from '../SyncTrash';
import { ModelSync } from './ModelSync';
import { ZoteroDiscovery } from './ZoteroDiscovery';
import { ZoteroSetupSteps } from '@/ui/library/ZoteroSetupSteps';

const failed = (error: unknown, fallback: string) => toast.show({ tone: 'error', message: error instanceof Error ? error.message : fallback });
const done = (message: string) => toast.show({ tone: 'success', message, duration: 2600 });

/** A short state beside a group title: a dot and a word. */
function Badge({ tone, children }: { tone: 'ok' | 'warn' | 'busy' | 'idle'; children: string }) {
  return (
    <span className="pp-set-badge" data-tone={tone}>
      <span aria-hidden="true" />
      {children}
    </span>
  );
}

const jianguoyun = 'https://dav.jianguoyun.com/dav/';

function PdfDownloads({ value, disabled, onChange }: { value: PdfMode; disabled: boolean; onChange: (value: PdfMode) => void }) {
  return (
    <SettingRow label="PDF 下载" hint="按需下载只在打开或导出时取回原件，已下载的文件会保留">
      <Segmented
        label="PDF 下载"
        size="sm"
        disabled={disabled}
        value={value}
        options={[{ value: 'on-demand', label: '按需' }, { value: 'all', label: '全部' }]}
        onChange={onChange}
      />
    </SettingRow>
  );
}

/** The page owns only the connection probe. Background jobs survive navigation. */
function WebDavGroup() {
  const { connections, state } = useSync();
  const dav = connections.dav;
  const generation = dav?.generation ?? 'legacy';
  const [editing, setEditing] = useState(false);
  const [url, setUrl] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [modelOffer, setModelOffer] = useState<string>();
  const [offer, setOffer] = useState<string>();
  const [mode, setMode] = useState<PdfMode>('on-demand');
  const controller = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => controller.current?.abort(), []);

  const edit = (open: boolean) => {
    setEditing(open);
    setUrl(dav?.url ?? '');
    setUsername(dav?.username ?? '');
    setPassword('');
  };

  const connect = async () => {
    const address = url.trim(), user = username.trim();
    setBusy(true);
    const db = new ConnectionStore();
    const abort = new AbortController();
    controller.current = abort;
    try {
      if (!(await requestImportOrigin(address))) throw new Error('没有获得 WebDAV 访问权限');
      const old = await db.dav();
      const same = old?.url === address && old.username === user;
      const secret = password || (same ? old.password : '');
      if (!secret) throw new Error('请输入 WebDAV 密码');
      const connection = { url: address, username: user, password: secret };
      await new WebDavClient(connection).probe(abort.signal, false);
      abort.signal.throwIfAborted();
      const automatic = same && !!dav?.automatic;
      const next = await db.saveDav(connection, false, automatic, same ? dav?.pdfs : 'on-demand');
      setPassword('');
      setEditing(false);
      setMode('on-demand');
      if (!same) setModelOffer(next);
      await requestSync('configure', { start: automatic, generation: next });
      if (same) done('WebDAV 已连接');
    } catch (error) {
      if (!abort.signal.aborted) failed(new Error(syncError(error)), '连接失败');
    } finally {
      await db.close();
      controller.current = undefined;
      setBusy(false);
    }
  };

  const update = async (patch: { automatic?: boolean; pdfs?: PdfMode }) => {
    const db = new ConnectionStore();
    setBusy(true);
    try {
      await db.setSyncOptions(generation, patch);
      setOffer(undefined);
      await requestSync('configure', { generation, start: patch.automatic ?? dav?.automatic });
    } catch (error) {
      failed(error, '没能保存');
    } finally {
      await db.close();
      setBusy(false);
    }
  };

  const disconnect = async () => {
    const db = new ConnectionStore();
    try {
      await db.disconnect('dav');
      setUrl('');
      setUsername('');
      setPassword('');
      await requestSync('configure');
    } catch (error) {
      failed(error, '没能断开');
    } finally {
      await db.close();
    }
  };

  const cancel = async () => {
    setCancelling(true);
    const db = new ConnectionStore();
    // Interrupt network I/O immediately. The local revocation also works
    // when the worker cannot service messages or has already been evicted.
    const { job } = state;
    const interrupt = requestSync('cancel', { generation, job });
    void interrupt.catch(() => {});
    try {
      if (job) await db.cancelSync(generation, job);
      else await interrupt;
    } catch (error) {
      failed(error, '没能取消同步');
    } finally {
      await db.close();
      setCancelling(false);
    }
  };

  const running = state.phase === 'running';
  const problem = state.phase === 'failed' || state.phase === 'partial';
  const badge = !dav ? <Badge tone="idle">未连接</Badge>
    : running ? <Badge tone="busy">同步中</Badge>
    : problem ? <Badge tone="warn">{state.phase === 'partial' ? `${state.failedFiles} 个附件待重试` : '同步失败'}</Badge>
    : state.phase === 'success' ? <Badge tone="ok">已同步</Badge>
    : <Badge tone="idle">已连接</Badge>;
  const last = state.lastSuccess ? sinceText(state.lastSuccess) : '尚未同步';
  const next = problem && dav?.automatic && state.retryAt
    ? new Date(state.retryAt).toLocaleTimeString('zh-CN', { hour12: false }) : undefined;
  const status = running || (state.phase === 'idle' && state.message) ? state.message
    : next ? `${next} 自动重试` : problem && state.lastSuccess ? `上次成功 ${last}` : last;

  return (
    <SettingGroup title="WebDAV 同步" actions={badge} tour="webdav">
      {!dav || editing ? (
        <>
          <SettingRow label="地址" hint={/^http:/i.test(url.trim()) ? 'HTTP 不加密传输，账号、密码和同步内容可能被读取。' : '填写 WebDAV 根地址，纸间会创建 paperpane 目录'}>
            <TextField label="WebDAV 地址" hideLabel placeholder="https://dav.example.com/" value={url} onChange={setUrl} />
          </SettingRow>
          <SettingRow label="用户名">
            <TextField label="WebDAV 用户名" hideLabel value={username} onChange={setUsername} />
          </SettingRow>
          <SettingRow label="密码">
            <TextField
              label="WebDAV 密码"
              hideLabel
              type="password"
              autoComplete="new-password"
              value={password}
              onChange={setPassword}
              placeholder={dav?.hasPassword && url === dav.url && username === dav.username ? '留空保持不变' : url === jianguoyun ? '坚果云应用密码' : ''}
            />
          </SettingRow>
          <div className="pp-set-actions">
            {busy && <ProgressBar label="正在连接" />}
            {editing ? (
              <Button size="sm" variant="quiet" disabled={busy} onClick={() => edit(false)}>取消</Button>
            ) : !url && (
              <Button size="sm" variant="quiet" disabled={busy} onClick={() => setUrl(jianguoyun)}>使用坚果云</Button>
            )}
            <Button size="sm" variant="primary" disabled={busy || !url.trim()} onClick={() => void connect()}>连接</Button>
          </div>
        </>
      ) : (
        <>
          <SettingRow label="服务器">
            <span className="pp-set-value" title={dav.url}>
              {dav.username ? `${dav.username} · ` : ''}
              {dav.url.replace(/^https?:\/\//, '')}
            </span>
            <Button size="sm" variant="quiet" disabled={busy || running} onClick={() => edit(true)}>修改</Button>
            <Button size="sm" variant="quiet" disabled={busy || running} onClick={() => void disconnect()}>断开</Button>
          </SettingRow>
          <SettingRow label="立即同步" hint="自动合并各设备的改动，同一处的不同改动另存为版本" error={problem ? state.message : undefined}>
            <span className="pp-set-value" role="status">{status}</span>
            <Button
              size="sm"
              variant={running ? 'quiet' : 'plain'}
              disabled={running ? cancelling : busy}
              onClick={() => running ? void cancel() : void requestSync('manual', { generation }).catch(e => failed(e, '同步失败'))}
            >
              {running ? (cancelling ? '取消中…' : '取消') : problem ? '重试' : '同步'}
            </Button>
          </SettingRow>
          <SettingRow label="自动同步" hint="编辑后自动上传，打开文献库或论文时检查更新">
            <Switch label="自动同步" hideLabel checked={dav.automatic} disabled={running || busy} onChange={automatic => void update({ automatic })} />
          </SettingRow>
          <PdfDownloads value={dav.pdfs ?? 'all'} disabled={running || busy} onChange={pdfs => void update({ pdfs })} />
          <ModelSync key={generation} generation={generation} first={modelOffer === generation}
            onFinish={() => { setModelOffer(undefined); setOffer(generation); }} />
          <SyncConflicts />
          <ZoteroDiscovery />
        </>
      )}
      <Dialog
        open={!!offer && offer === generation}
        onClose={() => setOffer(undefined)}
        title="开启自动同步？"
        description="本机与云端的文献、批注和笔记将自动合并。"
        footer={
          <>
            <Button onClick={() => setOffer(undefined)} disabled={busy}>仅连接</Button>
            <Button variant="primary" onClick={() => void update({ automatic: true, pdfs: mode })} disabled={busy}>开启同步</Button>
          </>
        }
      >
        <PdfDownloads value={mode} disabled={busy} onChange={setMode} />
      </Dialog>
    </SettingGroup>
  );
}

/** Backups: a file on this computer, or a copy on the WebDAV server. */
function BackupGroup() {
  const { connections } = useSync();
  const transfer = useTransfer();
  const input = useRef<HTMLInputElement>(null);
  const [cloud, setCloud] = useState<string[] | undefined>();
  const [cloudBusy, setCloudBusy] = useState(false);

  useEffect(() => {
    if (!transfer.message) return;
    if (transfer.result) done(transfer.message);
    else toast.show({ tone: 'error', message: transfer.message });
  }, [transfer.message]);

  const download = async () => {
    const blob = await transfer.backup();
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Paperpane-${new Date().toISOString().slice(0, 10)}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  };
  const remote = async (action: 'upload' | 'list' | string) => {
    setCloudBusy(true);
    const db = new ConnectionStore();
    try {
      const connection = await db.dav();
      if (!connection) throw new Error('请先连接 WebDAV');
      const client = new WebDavClient(connection);
      if (action === 'upload') {
        const blob = await transfer.backup();
        if (blob) {
          await uploadCloudBackup(client, blob);
          done('云备份已保存');
        }
      } else if (action === 'list') {
        const paths = await cloudBackups(client);
        if (paths.length) setCloud(paths);
        else toast.show({ message: '服务器上还没有云备份' });
      } else {
        const blob = await downloadCloudBackup(client, action);
        await transfer.inspect(blob);
        setCloud(undefined);
      }
    } catch (error) {
      failed(error, '云备份操作失败');
    } finally {
      setCloudBusy(false);
      await db.close();
    }
  };

  const busy = transfer.busy || cloudBusy;
  const preview = transfer.preview;
  const records = preview?.databases.reduce((n, d) => n + Object.values(d.stores).reduce((m, r) => m + r.length, 0), 0) ?? 0;
  return (
    <SettingGroup title="备份" actions={busy ? <Badge tone="busy">处理中</Badge> : undefined}>
      <SettingRow label="本机备份" hint="论文、书目、批注、笔记和研究内容，不含密钥">
        <Button size="sm" disabled={busy} onClick={() => void download()}>
          导出
        </Button>
        <Button size="sm" disabled={busy} onClick={() => input.current?.click()}>
          恢复
        </Button>
      </SettingRow>
      <SettingRow label="云备份" hint={connections.dav ? '在 WebDAV 上另存一份完整备份' : '连接 WebDAV 后可用'}>
        <Button size="sm" disabled={busy || !connections.dav} onClick={() => void remote('upload')}>
          备份
        </Button>
        <Button size="sm" disabled={busy || !connections.dav} onClick={() => void remote('list')}>
          恢复
        </Button>
      </SettingRow>
      <SyncTrash />
      {busy && (
        <div className="pp-set-actions">
          <ProgressBar label="正在处理备份" />
        </div>
      )}
      <input
        ref={input}
        hidden
        type="file"
        accept=".zip,application/zip"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void transfer.inspect(file);
        }}
      />
      <Dialog open={cloud !== undefined} onClose={() => setCloud(undefined)} title="选择云备份">
        <ul className="pp-set-list">
          {cloud?.map((path) => (
            <li key={path}>
              <span>{path.split('/').at(-1)}</span>
              <Button size="sm" disabled={cloudBusy} onClick={() => void remote(path)}>
                恢复
              </Button>
            </li>
          ))}
        </ul>
      </Dialog>
      <Dialog
        open={!!preview}
        onClose={transfer.dismiss}
        title="恢复备份"
        description={
          preview
            ? `${preview.version === 1 ? '旧版备份，可能缺少笔记与图片' : preview.complete ? '完整备份' : '数据备份'} · ${preview.assets.length} 个附件 · ${records} 条记录`
            : undefined
        }
        footer={
          <>
            <Button onClick={transfer.dismiss} disabled={transfer.busy}>
              取消
            </Button>
            <Button variant="primary" onClick={() => void transfer.restore()} disabled={transfer.busy}>
              合并恢复
            </Button>
          </>
        }
      />
    </SettingGroup>
  );
}

/** Zotero: an API key for importing from and exporting to the Zotero library. */
function ZoteroGroup() {
  const { connections } = useSync();
  const zotero = connections.zotero;
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const connect = async () => {
    const access = requestImportOrigin('https://api.zotero.org');
    setBusy(true);
    const db = new ConnectionStore();
    try {
      if (!(await access)) throw new Error('没有获得 Zotero 访问权限');
      const secret = key || (await db.zotero());
      if (!secret) throw new Error('请输入 Zotero API Key');
      const result = await new ZoteroClient(secret).connection();
      await db.saveZotero(secret, String(result.userID), !!result.access.user?.write);
      setKey('');
      const missing = [!result.access.user?.files && '附件', !result.access.user?.notes && '笔记'].filter(Boolean);
      if (missing.length) toast.show({ tone: 'warning', message: `Zotero 已连接，但这个密钥不能读取${missing.join('和')}，它们不会导入` });
    } catch (error) {
      failed(error, '连接失败');
    } finally {
      setBusy(false);
      await db.close();
    }
  };
  const storage = async (value: ZoteroFileStorage) => {
    const db = new ConnectionStore();
    try {
      await db.saveZoteroStorage(value);
    } catch (error) {
      failed(error, '没能保存');
    } finally {
      await db.close();
    }
  };
  const disconnect = async () => {
    const db = new ConnectionStore();
    try {
      await db.disconnect('zotero');
      setKey('');
    } finally {
      await db.close();
    }
  };
  return (
    <SettingGroup title="Zotero" actions={zotero ? <Badge tone="ok">{zotero.writable ? '已连接 · 可导入导出' : '已连接 · 只读'}</Badge> : <Badge tone="idle">未连接</Badge>}>
      {zotero ? (
        <SettingRow label="API Key" hint="只保存在本机；断开后已导入的论文保留">
          <span className="pp-set-value">已设置</span>
          <Button size="sm" variant="quiet" onClick={() => void disconnect()}>
            断开
          </Button>
        </SettingRow>
      ) : (
        <SettingRow label="API Key">
          <TextField label="Zotero API Key" hideLabel type="password" autoComplete="new-password" value={key} onChange={setKey} />
          <Button size="sm" variant="primary" disabled={busy || !key.trim()} onClick={() => void connect()}>
            {busy ? '连接中…' : '连接'}
          </Button>
        </SettingRow>
      )}
      {zotero?.writable && (
        <SettingRow
          label="导出的 PDF 存到"
          hint={
            connections.dav
              ? 'Zotero 桌面端用 WebDAV 同步附件时选 WebDAV，PDF 会写进同一服务器的 zotero 文件夹'
              : '连接上方的 WebDAV 后，可以改存到 Zotero 用的 WebDAV'
          }
        >
          {connections.dav ? (
            <Segmented
              label="导出的 PDF 存到"
              size="sm"
              value={zoteroFileStorage(connections)}
              options={[
                { value: 'zotero', label: 'Zotero 存储' },
                { value: 'webdav', label: 'WebDAV' },
              ]}
              onChange={(value) => void storage(value)}
            />
          ) : (
            <span className="pp-set-value">Zotero 存储</span>
          )}
        </SettingRow>
      )}
      {!zotero && (
        <div className="pp-set-note">
          <ZoteroSetupSteps />
        </div>
      )}
    </SettingGroup>
  );
}

/** 同步与备份: WebDAV, backups and Zotero, each one group with its state beside the title. */
export function SyncPage() {
  return (
    <>
      <WebDavGroup />
      <BackupGroup />
      <ZoteroGroup />
    </>
  );
}
