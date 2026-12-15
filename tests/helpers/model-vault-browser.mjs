import assert from 'node:assert/strict';

export async function modelVaultBrowser({ browser, connect, button, files, screenshot, eventually }) {
  // Independent, disposable browser profiles. Two devices use the same IDs
  // but different services and API keys.
  const path = '/root/paperpane/model-config/config.bin';
  const vault = () => files.get(path)?.toString();
  const password = 'fixture models A';
  const next = 'fixture models B';
  const dialog = p => p.getByRole('dialog').last();
  const field = (p, label) => dialog(p).getByLabel(label, { exact: true });
  const click = (p, name) => button(dialog(p), name).click();
  const fresh = async (p, value) => {
    await field(p, '新配置密码').fill(value);
    await field(p, '确认密码').fill(value);
  };
  const row = p => p.locator('.pp-set-row').filter({ has: p.getByText('模型配置', { exact: true }) }).first();
  async function config(p, host) {
    return p.evaluate(async host => {
      const db = await new Promise(ok => { const r = indexedDB.open('paperpane'); r.onsuccess = () => ok(r.result); });
      const tx = db.transaction('meta', 'readwrite');
      const store = tx.objectStore('meta');
      const key = 'modelSettings-v1';
      if (host) {
        const view = {
          revision: host, endpoints: [{ id: 'same', name: '服务', baseUrl: 'https://' + host + '.invalid/v1', protocol: 'openai-chat', hasKey: true }],
          models: [{ id: 'model', endpointId: 'same', modelId: 'fixture', label: '模型', reasoning: { kind: 'none' }, vision: false, showInDiscussion: true, capabilitiesGuessed: true }],
          defaultModelId: 'model', features: [], prompts: [], translationApis: [],
          runtime: { concurrency: 2, timeoutSec: 120, maxOutputTokens: null },
          sync: { enabled: false, webdavUrl: '', username: '', hasPassword: false, uploadPdfs: true },
        };
        store.put({ key, value: { view, keys: { same: 'private-' + host } } });
      }
      const result = await new Promise(ok => { const r = store.get(key); r.onsuccess = () => ok(r.result?.value); });
      await new Promise(ok => tx.oncomplete = ok);
      db.close();
      return result;
    }, host);
  }

  let a = await browser('model-first');
  await config(a.p, 'first');
  await connect(a.p);
  await field(a.p, '新配置密码').waitFor();
  await screenshot(a.p, 'model-create');
  await fresh(a.p, password);
  await screenshot(a.p, 'model-password');
  await dialog(a.p).getByText('信任此设备').click();
  await click(a.p, '加密上传');
  await button(a.p, '仅连接').click();
  await row(a.p).getByText('已同步').waitFor();
  // Trusted unlock survives an actual browser restart. Changing a provider
  // through the form triggers an independent encrypted upload.
  await a.context.close();
  a = await browser('model-first', undefined, false);
  await row(a.p).getByText('已同步').waitFor();
  if (files.size) {
    const automatic = a.p.getByRole('switch', { name: '自动同步' });
    await automatic.click();
    await eventually(async () => await automatic.isEnabled() && await automatic.getAttribute('aria-checked') === 'true', 'enabled automatic model sync');
    const settings = await a.context.newPage();
    await settings.goto(a.root + '/options.html#models');
    await settings.locator('.pp-provider-card').filter({ hasText: '服务' }).first().click();
    const beforeEdit = vault();
    await settings.getByLabel('API 密钥', { exact: true }).fill('private-first-updated');
    await button(settings.locator('.pp-set-savebar'), '保存').click();
    await eventually(async () => vault() !== beforeEdit, 'automatic encrypted upload after a settings edit');
    assert.doesNotMatch(vault(), /private-first-updated/);
    await settings.close();
    await automatic.click();
    await eventually(async () => await automatic.getAttribute('aria-checked') === 'false', 'manual sync selected');
    console.log('✓ trusted key survives restart; actual settings save updates ciphertext');
  }
  const original = vault();
  assert(original);
  assert.doesNotMatch(original, /first|private-|fixture|invalid/);
  const b = await browser('model-second');
  await config(b.p, 'second');
  await connect(b.p);
  await field(b.p, '配置密码').waitFor();
  await screenshot(b.p, 'model-unlock', 640, 'dark');
  await field(b.p, '配置密码').fill(next);
  await click(b.p, '解锁');
  await dialog(b.p).getByText(/密码不正确/).waitFor();
  assert.equal(vault(), original);
  assert.equal((await config(b.p)).keys.same, 'private-second');
  await field(b.p, '配置密码').fill(password);
  await click(b.p, '解锁');
  await button(b.p, '都保留').waitFor();
  await screenshot(b.p, 'model-review', 640);
  await click(b.p, '确认');
  await button(b.p, '仅连接').click();
  await row(b.p).getByText('已同步').waitFor();
  const merged = await config(b.p);
  assert.deepEqual(merged.view.endpoints.map(e => e.name), ['服务', '服务（1）']);
  for (const endpoint of merged.view.endpoints) {
    const host = new URL(endpoint.baseUrl).hostname.split('.')[0];
    assert.equal(merged.keys[endpoint.id], 'private-' + host + (files.size && host === 'first' ? '-updated' : ''));
    assert(merged.view.models.some(m => m.endpointId === endpoint.id));
  }
  assert.doesNotMatch(vault(), /private-|second|first|invalid|fixture/);
  await button(row(b.p), '管理').click();
  await click(b.p, '修改密码');
  await field(b.p, '原配置密码').fill(password);
  await fresh(b.p, next);
  await click(b.p, '保存新密码');
  await dialog(b.p).waitFor({ state: 'hidden' });
  const rotated = vault();
  await button(row(a.p), '管理').click();
  await click(a.p, '立即同步');
  await field(a.p, '配置密码').fill(password);
  await click(a.p, '解锁');
  await dialog(a.p).getByText(/密码不正确/).waitFor();
  assert.equal(vault(), rotated);
  await field(a.p, '配置密码').fill(next);
  await click(a.p, '解锁');
  await click(a.p, '使用云端');
  await click(a.p, '确认');
  await eventually(async () => (await config(a.p)).view.endpoints.length === 2, 'applying rotated vault');
  const c = await browser('model-forgot');
  await connect(c.p);
  await click(c.p, '忘记密码');
  await fresh(c.p, 'third fixture password');
  await click(c.p, '下一步');
  await screenshot(c.p, 'model-reset', 640, 'dark');
  assert.equal(vault(), rotated);
  await click(c.p, '清空并重置');
  await button(c.p, '仅连接').click();
  assert.notEqual(vault(), rotated);
  assert.deepEqual([...files.keys()].filter(k => k.includes('/model-config/')), [path]);
  assert.equal((await config(a.p)).view.endpoints.length, 2);
  assert.equal((await config(b.p)).view.endpoints.length, 2);
  assert.equal(await config(c.p), undefined);
  await Promise.all([a,b,c].map(x => x.context.close()));
  console.log('✓ model vault creation, wrong password, merge, rekey, reset and local retention');

  if (!files.has(path)) return;
  // New directory on the in-memory fixture, never the user's DAV server.
  files.delete(path);
  const d = await browser('model-plain');
  await config(d.p, 'plain');
  await connect(d.p);
  await dialog(d.p).getByText(/密码留空/).waitFor();
  await click(d.p, '明文上传');
  await button(d.p, '仅连接').click();
  await row(d.p).getByText('明文 · 已同步').waitFor();
  assert.match(vault(), /private-plain/);
  const e = await browser('model-plain-second');
  await connect(e.p);
  await click(e.p, '查看配置');
  await click(e.p, '确认');
  await button(e.p, '仅连接').click();
  assert.equal((await config(e.p)).keys.same, 'private-plain');
  await button(row(d.p), '管理').click();
  await click(d.p, '设置密码');
  await fresh(d.p, '1');
  await screenshot(d.p, 'model-short-password', 560, 'dark');
  await click(d.p, '保存新密码');
  await dialog(d.p).waitFor({ state: 'hidden' });
  assert.doesNotMatch(vault(), /private-plain/);
  await button(row(d.p), '管理').click();
  await click(d.p, '修改密码');
  await field(d.p, '原配置密码').fill('1');
  await click(d.p, '明文保存');
  await dialog(d.p).waitFor({ state: 'hidden' });
  assert.match(vault(), /private-plain/);
  await Promise.all([d,e].map(x => x.context.close()));
  console.log('✓ plaintext opt-in and second device, one-character encryption, switch back to plaintext');
}
