import { useEffect, useRef, useState } from 'react';
import { Button, Checkbox, Dialog, Segmented, TextField, toast } from '@/ui/components';
import { ModelVault, type Command, type Decision, type Preview, type Result } from '@/sync/models/vault';
import { MODEL_LINK } from '@/data/model-edits';
import { syncError } from '@/sync/webdav-client';
import { SettingRow } from '../SettingRow';

type Step = 'inspect' | 'plain' | 'create' | 'unlock' | 'manage' | 'change' | 'review' | 'reset' | 'confirm';
const titles: Record<Step, string> = {
  inspect: '模型配置', plain: '云端模型配置未加密', create: '同步模型配置', unlock: '解锁模型配置', manage: '模型配置',
  change: '修改配置密码', review: '选择模型配置', reset: '重置配置密码', confirm: '清空云端模型配置？',
};
const actions: Record<Step, string> = {
  inspect: '重试', plain: '查看配置', create: '加密上传', unlock: '解锁', manage: '修改密码', change: '保存新密码',
  review: '确认', reset: '下一步', confirm: '清空并重置',
};
const status = { off: '未开启', locked: '未解锁', ready: '已同步', pending: '待同步', review: '待确认', retry: '同步失败' };
function detail(side: Preview['local']) {
  if (side.empty) return '暂无配置';
  return [side.models + ' 个模型', side.apis ? side.apis + ' 个翻译服务' : '', ...side.hosts].filter(Boolean).join(' · ');
}

export function ModelSync({ generation, first, onFinish }: { generation: string; first: boolean; onFinish: () => void }) {
  const [state, setState] = useState<Result>({ phase: 'off' });
  const [step, setStep] = useState<Step>();
  const [sourcePlain, setSourcePlain] = useState(false);
  const [expected, setExpected] = useState<string>();
  const [preview, setPreview] = useState<Preview>();
  const [choice, choose] = useState<Decision>('both');
  const [password, setPassword] = useState('');
  const [old, setOld] = useState('');
  const [repeat, setRepeat] = useState('');
  const [trust, setTrust] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const current = useRef<AbortController | undefined>(undefined);
  const active = step ?? 'inspect';
  const creating = active === 'create' || active === 'reset' || active === 'change';
  const plainWrite = creating && password === '';
  const action = active === 'create' && plainWrite ? '明文上传'
    : active === 'change' && !sourcePlain && plainWrite ? '明文保存'
    : active === 'manage' && state.plain ? '设置密码'
    : active === 'confirm' && !password ? '清空并改为明文' : actions[active];
  const clear = () => { setPassword(''); setOld(''); setRepeat(''); setError(''); };
  const close = () => {
    current.current?.abort();
    setBusy(false);
    clear();
    setStep(undefined);
    setPreview(undefined);
    setTrust(false);
    if (first) onFinish();
  };

  const execute = async (command: Command, next?: Step) => {
    current.current?.abort();
    const abort = current.current = new AbortController();
    const db = new ModelVault();
    setBusy(true);
    setError('');
    try {
      const result = await db.perform({ generation, signal: abort.signal }, command);
      if (abort.signal.aborted) return;
      if (command.type === 'inspect') {
        setExpected(result.expected);
        if (next && !result.expected) throw new Error('云端配置缺失，请核对同步目录');
        setSourcePlain(!!result.plain);
        setStep(next ?? (result.expected ? result.plain ? 'plain' : 'unlock' : 'create'));
        return;
      }
      setState(result);
      clear();
      if (result.preview) {
        setPreview(result.preview);
        choose(result.preview.local.empty ? 'remote' : result.preview.cloud.empty ? 'local' : result.preview.incomingOnly ? 'remote' : 'both');
        setStep('review');
      } else if (result.phase === 'retry') setError('模型配置同步失败，请稍后重试');
      else if (result.phase === 'locked' && command.type !== 'reset') {
        setExpected(result.expected);
        setSourcePlain(!!result.plain);
        setStep(result.plain ? 'plain' : 'unlock');
      }
      else {
        close();
        toast.show({ message: command.type === 'reset' ? '云端模型配置已清空，本机配置已保留'
          : command.type === 'disable' ? '已关闭本机模型同步' : command.type === 'change' ? '配置密码已修改' : '模型配置已同步' });
      }
    } catch (e) {
      if (!abort.signal.aborted) setError(syncError(e));
    } finally {
      if (!abort.signal.aborted) setBusy(false);
      await db.close();
    }
  };

  useEffect(() => {
    let alive = true;
    const db = new ModelVault();
    const refresh = () => void db.modelStatus().then(s => { if (alive) setState(s); }).catch(() => {});
    refresh();
    const channel = new BroadcastChannel('paperpane-transfer');
    channel.onmessage = e => { if (e.data?.key === MODEL_LINK) refresh(); };
    return () => { alive = false; channel.close(); current.current?.abort(); void db.close(); };
  }, [generation]);
  useEffect(() => {
    if (first) { setStep('inspect'); void execute({ type: 'inspect' }); }
  }, [first]);

  const open = () => {
    clear();
    setTrust(!!state.trusted);
    if (state.phase === 'review') { setStep('inspect'); void execute({ type: 'review' }); }
    else if (state.phase === 'off' || state.phase === 'locked') { setStep('inspect'); void execute({ type: 'inspect' }); }
    else setStep('manage');
  };
  const submit = () => {
    if (busy) return;
    if (creating && password !== repeat) return setError('两次输入的密码不一致');
    if (active === 'plain') return void execute({ type: 'acceptPlain', expected: expected! });
    if (active === 'reset') { setError(''); return setStep('confirm'); }
    if (active === 'manage') return void execute({ type: 'inspect' }, 'change');
    if (active === 'inspect') return void execute({ type: 'inspect' });
    if (active === 'review') return void execute({ type: 'choose', decision: choice, token: preview!.token });
    void execute({ type: active === 'confirm' ? 'reset' : active, password, trust, old, expected });
  };
  const description = {
    inspect: busy ? '正在检查云端配置…' : undefined,
    create: '设置密码可加密接口、密钥和提示词。跳过不影响文献同步。',
    plain: '有权读取此目录的人可以查看 API 密钥。请核对来源后再启用同步。',
    unlock: '输入配置密码以读取云端模型和密钥。可稍后解锁。',
    manage: state.plain ? '当前为明文同步，能读取云端文件的人可查看 API 密钥。' : '关闭同步会保留本机和云端的模型配置。',
    change: sourcePlain ? '加密后，其他设备需重新解锁。历史明文副本仍可能保留。' : '云端配置会保留，其他设备需要重新确认。',
    reset: '下一步将确认清空云端模型配置。',
    confirm: '旧的云端模型配置将移除。本机配置、论文和笔记不受影响。' + (password ? '' : '之后将使用明文同步。'),
    review: choice === 'both' ? '合并接口和模型，同名项加序号，默认选择沿用本机。'
      : choice === 'local' ? '用本机配置替换云端配置。' : '用云端配置替换本机配置。请核对服务地址。',
  }[active];
  return <>
    <SettingRow label="模型配置" hint="同步模型、API 密钥和提示词。可用独立密码加密。">
      <span className="pp-set-value">{state.plain ? (state.phase === 'locked' ? '云端未加密' : '明文 · ' + status[state.phase]) : status[state.phase]}</span>
      <Button size="sm" variant="quiet" onClick={open}>{state.phase === 'off' ? '开启' : state.phase === 'locked' ? (state.plain ? '查看配置' : '解锁')
        : state.phase === 'review' ? '选择配置' : '管理'}</Button>
    </SettingRow>
    <Dialog open={!!step} onClose={close} title={titles[active]} description={description} size={active === 'review' ? 'md' : 'sm'}
      footer={<>
        {(active === 'manage' || active === 'review') && <Button variant="quiet" disabled={busy} onClick={() => void execute({ type: 'disable' })}>关闭同步</Button>}
        {active === 'manage' && <Button disabled={busy} onClick={() => void execute({ type: 'sync' })}>立即同步</Button>}
        {active !== 'manage' && <Button disabled={busy && active !== 'inspect'} onClick={close}>
          {first && ['inspect','create','unlock','plain'].includes(active) ? (active === 'plain' ? '跳过' : active === 'unlock' ? '稍后解锁' : '暂不上传') : '取消'}
        </Button>}
        {!(active === 'inspect' && busy) && <Button variant={active === 'confirm' ? 'danger' : 'primary'} disabled={busy ||
          (creating && !!password && !repeat) || (active === 'unlock' && !password) || (active === 'change' && (sourcePlain ? !password : !old))}
          onClick={submit}>{busy ? '处理中…' : action}</Button>}
      </>}>
      <div className="pp-model-sync">
        {active === 'change' && !sourcePlain && <TextField label="原配置密码" type="password" autoComplete="off" value={old} onChange={setOld} disabled={busy} />}
        {(creating || active === 'unlock') && <TextField label={creating ? '新配置密码' : '配置密码'} type="password"
          autoComplete="new-password" placeholder={creating && !(active === 'change' && sourcePlain) ? '可选，留空不加密' : undefined} value={password}
          onChange={v => { setPassword(v); if (!v) setRepeat(''); setError(''); }} disabled={busy} />}
        {plainWrite && !(active === 'change' && sourcePlain) && <span className="pp-model-sync__notice">密码留空，能读取云端文件的人都能看到 API 密钥。</span>}
        {creating && password && password.trim().length < 10 && <span className="pp-model-sync__notice">短密码容易被猜到，建议使用更长的独立密码。</span>}
        {creating && password && <TextField label="确认密码" type="password" autoComplete="new-password" value={repeat} onChange={setRepeat} disabled={busy} />}
        {(active === 'unlock' || (active === 'change' && !sourcePlain) || (creating && !!password && active !== 'reset')) && <div className="pp-model-sync__trust">
          {!plainWrite && <Checkbox label="信任此设备" checked={trust} onChange={setTrust} disabled={busy} />}
          {(active === 'unlock' || (active === 'change' && !sourcePlain)) && <Button size="sm" variant="quiet" disabled={busy} onClick={() => { clear(); setStep('reset'); }}>忘记密码</Button>}
        </div>}
        {active === 'review' && preview && <>
          {state.plain && <span className="pp-model-sync__notice">明文同步会将 API 密钥一并保存在云端。</span>}
          <SettingRow label="本机" description={detail(preview.local)}>{null}</SettingRow>
          <SettingRow label="云端" description={detail(preview.cloud)}>{null}</SettingRow>
          {!preview.local.empty && !preview.cloud.empty && <Segmented<Decision> label="配置选择" stretch value={choice} onChange={choose}
            options={[{ value: 'both', label: '都保留' }, { value: 'remote', label: '使用云端' }, { value: 'local', label: '使用本机' }]} />}
        </>}
        {error && <span className="pp-set-row__error" role="alert">{error}</span>}
      </div>
    </Dialog>
  </>;
}
