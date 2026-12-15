// Build the MV3 extension first. Each browser has a fresh temporary profile.
// The only reachable DAV origin is this test's loopback server.
import assert from 'node:assert/strict';
import { modelVaultBrowser } from './helpers/model-vault-browser.mjs';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { unzipSync } from 'fflate';

const { chromium } = await import(process.env.PAPERPANE_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PAPERPANE_PLAYWRIGHT_MODULE).href : 'playwright');
const extension = resolve(process.env.PAPERPANE_EXTENSION ?? '.output/chrome-mv3');
const out = resolve(process.env.PAPERPANE_SCREENSHOTS ?? 'backups/checks/sync-v2');
await mkdir(out, { recursive: true });
const profiles = await mkdtemp(join(tmpdir(), 'paperpane-dav-'));
const contexts = [], errors = [], requests = [], files = new Map(), folders = new Set(['/root']);
const upgradePath = join(profiles, 'upgrade-build');
const credentials = 'Basic ' + Buffer.from('reader:fixture').toString('base64');
let stallNext = false, stalled = false;
let delay = 0, failSync = false, failPDF = false, limited = false;

const server = createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).replace(/\/$/, '');
  if (req.headers.authorization !== credentials) return res.writeHead(401).end();
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const method = req.method;
  requests.push(method + ' ' + path);
  if (path.endsWith('writers.json') && method === 'GET') {
    if (stallNext) {
      stallNext = false;
      stalled = true;
      res.on('close', () => { stalled = false; });
      return; // Only a real abort can release this request.
    }
    if (delay) await wait(delay);
    if (failSync) return res.writeHead(503).end();
    if (limited) return res.writeHead(429, { 'Retry-After': '3' }).end();
  }
  if (path.endsWith('.pdf') && failPDF) return res.writeHead(503).end();
  if (method === 'MKCOL') {
    if (folders.has(path)) return res.writeHead(405).end();
    folders.add(path);
    return res.writeHead(201).end();
  }
  if (method === 'PUT') {
    if (!folders.has(path.slice(0, path.lastIndexOf('/')))) return res.writeHead(409).end();
    files.set(path, Buffer.concat(chunks));
    return res.writeHead(201).end();
  }
  if (method === 'MOVE') {
    const dest = new URL(req.headers.destination).pathname;
    if (!files.has(path)) return res.writeHead(404).end();
    if (files.has(dest) && req.headers.overwrite === 'F') return res.writeHead(412).end();
    files.set(dest, files.get(path));
    files.delete(path);
    return res.writeHead(201).end();
  }
  if (method === 'DELETE') {
    files.delete(path);
    return res.writeHead(204).end();
  }
  if (method === 'GET') {
    if (!files.has(path)) return res.writeHead(404).end();
    return res.writeHead(200, { 'Content-Length': files.get(path).length }).end(files.get(path));
  }
  if (method === 'PROPFIND') {
    if (!folders.has(path) && !files.has(path)) return res.writeHead(404).end();
    const paths = [...files.keys()].filter(k => k.startsWith(path + '/') && !k.slice(path.length + 1).includes('/'));
    const xml = paths.map(k => '<d:response><d:href>' + k + '</d:href></d:response>').join('');
    return res.writeHead(207, { 'Content-Type': 'application/xml' }).end('<d:multistatus xmlns:d="DAV:">' + xml + '</d:multistatus>');
  }
  res.writeHead(405).end();
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const dav = 'http://127.0.0.1:' + server.address().port + '/root/';
const button = (page, name) => page.getByRole('button', { name, exact: true }).first();
const automatic = page => page.getByRole('switch', { name: '自动同步' });
const getPDFs = () => requests.filter(r => r.startsWith('GET ') && r.endsWith('.pdf')).length;

async function eventually(check, description, ms = 14000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await wait(100);
  }
  throw new Error('Timed out waiting for ' + description);
}

async function browser(profile, build = extension, fresh = true) {
  const context = await chromium.launchPersistentContext(join(profiles, profile), {
    executablePath: process.env.PAPERPANE_CHROMIUM,
    headless: true,
    viewport: { width: 1200, height: 880 },
    reducedMotion: 'reduce',
    colorScheme: 'light',
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--disable-extensions-except=' + build, '--load-extension=' + build, '--disable-background-networking',
      '--no-proxy-server', '--host-resolver-rules=MAP dav.test 127.0.0.1, MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  contexts.push(context);
  context.setDefaultTimeout(10000);
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const root = 'chrome-extension://' + new URL(worker.url()).host;
  const p = await context.newPage();
  await p.goto(root + '/options.html#sync');
  if (fresh) await button(p, '稍后').click();
  await wait(280);
  return { context, worker, p, root };
}

async function connect(p, address = dav) {
  await p.getByLabel('WebDAV 地址').fill(address);
  await p.getByLabel('WebDAV 用户名').fill('reader');
  await p.getByLabel('WebDAV 密码').fill('fixture');
  await button(p, '连接').click();
  await button(p, '同步').waitFor({ state: 'attached' });
}

async function screenshot(p, name, width = 1200, colorScheme = 'light') {
  await p.setViewportSize({ width, height: 880 });
  await p.emulateMedia({ colorScheme });
  await p.mouse.move(0, 0);
  await p.evaluate(() => document.fonts.ready);
  await wait(270);
  await p.screenshot({ path: join(out, name + '.png') });
  const overflow = await p.evaluate(() => Math.max(0, ...[document.body, ...document.querySelectorAll('[data-tour=webdav], [role=dialog], .pp-set-row')].map(e => e.scrollWidth - e.clientWidth)));
  assert.equal(overflow, 0, name + ' horizontally overflows');
  const dialog = p.locator('.pp-dialog[open]');
  if (await dialog.count() && !name.startsWith('before-')) {
    assert.equal(await dialog.first().evaluate(e => getComputedStyle(e).borderTopWidth), '0px', 'dialog picked up a row divider');
  }
}

async function state(p) {
  return p.evaluate(async () => {
    const read = req => new Promise((ok, fail) => {
      req.onsuccess = () => ok(req.result);
      req.onerror = () => fail(req.error);
    });
    const db = await read(indexedDB.open('paperpane'));
    const tx = db.transaction(['meta', 'documents', 'assets', 'libraryItems']);
    const [status, edit, notes, docs, assets, items] = await Promise.all([
      read(tx.objectStore('meta').get('transfer-sync-state')),
      read(tx.objectStore('meta').get('transfer-sync-edit')),
      read(tx.objectStore('meta').getAll(IDBKeyRange.bound('notes:v1:', 'notes:v1:\uffff'))),
      read(tx.objectStore('documents').getAll()),
      read(tx.objectStore('assets').getAllKeys()),
      read(tx.objectStore('libraryItems').getAll()),
    ]);
    db.close();
    return { status: status?.value, edit: edit?.value, docs, assets, items,
      notes: notes.map(note => note.value.version.content.markdown.trim()) };
  });
}

async function manual(p) {
  const before = (await state(p)).status.lastSuccess;
  await button(p, '同步').click();
  await eventually(async () => {
    const { status } = await state(p);
    return status.phase === 'success' && status.lastSuccess !== before;
  }, 'manual success');
  await successful(p);
}

async function noteEditor(page) {
  await page.locator('[aria-label="笔记"]').first().click();
  const editor = page.getByRole('textbox', { name: '论文笔记' });
  await editor.waitFor();
  return editor;
}

async function writeNote(page, editor, text) {
  await editor.click();
  await editor.press('ControlOrMeta+a');
  await page.keyboard.insertText(text);
  await eventually(async () => (await state(page)).notes.includes(text), 'note persisted');
}

async function fixture(title) {
  const pdf = await PDFDocument.create();
  pdf.setTitle(title);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const page = pdf.addPage([440, 550]);
  page.drawText(title, { x: 32, y: 490, size: 18, font });
  page.drawText('Paperpane WebDAV sync fixture', { x: 32, y: 450, size: 12, font });
  const buffer = Buffer.from(await pdf.save());
  return { name: title + '.pdf', mimeType: 'application/pdf', buffer };
}

async function successful(p) {
  await p.locator('[data-tour=webdav]').getByText('已同步', { exact: true }).waitFor();
}

async function libraryFlow() {
  if (process.env.PAPERPANE_BASELINE) {
    await cp(resolve(process.env.PAPERPANE_BASELINE), upgradePath, { recursive: true });
    const base = await browser('before', upgradePath);
    await screenshot(base.p, 'before-connect');
    await connect(base.p);
    await base.p.getByText('WebDAV 已连接', { exact: true }).first().waitFor({ state: 'hidden' });
    await screenshot(base.p, 'before-settings');
    await base.context.close();
  }
  const a = await browser('a');
  await screenshot(a.p, 'connect');
  await button(a.p, '使用坚果云').click();
  assert.equal(await a.p.getByLabel('WebDAV 地址').inputValue(), 'https://dav.jianguoyun.com/dav/');
  await connect(a.p);
  await button(a.p, '暂不上传').click();
  await button(a.p, '仅连接').waitFor();
  await screenshot(a.p, 'confirm');
  await screenshot(a.p, 'confirm-dark', 760, 'dark');
  await button(a.p, '仅连接').click();
  await screenshot(a.p, 'connected');
  assert.equal(await automatic(a.p).getAttribute('aria-checked'), 'false');
  assert(!requests.some(r => r.includes('/sync-v2')), 'connecting alone must not sync');
  assert.equal(files.size, 0);
  await automatic(a.p).click();
  await successful(a.p);
  assert.equal((await a.worker.evaluate(() => chrome.alarms.get('paperpane-sync'))).periodInMinutes, 5);
  console.log('✓ consent and automatic alarm');

  const library = await a.context.newPage();
  await library.goto(a.root + '/library.html');
  const books = [await fixture('Field Notes'), await fixture('Climate Models')];
  await library.locator('input[type=file][accept*=pdf]').setInputFiles(books);
  await eventually(() => [...files.keys()].filter(k => k.endsWith('.pdf')).length === 2, 'automatic upload after import');
  await successful(a.p);
  for (const { buffer } of books) {
    const hash = createHash('sha256').update(buffer).digest('hex');
    assert.deepEqual(files.get('/root/paperpane/assets/' + hash + '.pdf'), buffer);
  }
  await library.close();
  console.log('✓ real library import and automatic upload');

  const b = await browser('b');
  const before = getPDFs();
  // The second device uses an HTTP hostname, mapped only in this test browser.
  await connect(b.p, dav.replace('127.0.0.1', 'dav.test'));
  await button(b.p, '暂不上传').click();
  await button(b.p, '开启同步').click();
  await successful(b.p);
  const cloud = await state(b.p);
  assert.equal(cloud.items.length, 2);
  assert.equal(cloud.docs.length, 2);
  assert(cloud.docs.every(doc => doc.file.availability === 'remote'));
  assert.deepEqual(cloud.assets, []);
  assert.equal(getPDFs(), before);
  await screenshot(b.p, 'settings');
  await screenshot(b.p, 'dark', 1200, 'dark');
  await screenshot(b.p, 'narrow', 760);
  await screenshot(b.p, 'compact', 640);
  await screenshot(b.p, 'small', 560);
  await b.p.setViewportSize({ width: 1200, height: 880 });
  const shelf = await b.context.newPage();
  await shelf.goto(b.root + '/library.html');
  await shelf.getByText('Field Notes', { exact: true }).first().waitFor();
  await wait(500);
  assert.equal(getPDFs(), before, 'opening the library must not download cloud PDFs');
  failPDF = true;
  const reader = await b.context.newPage();
  await reader.goto(b.root + '/reader.html?item=' + cloud.items[0].id);
  await button(reader, '重试').waitFor();
  await screenshot(reader, 'pdf-retry');
  failPDF = false;
  await button(reader, '重试').click();
  await reader.locator('.textLayer span').first().waitFor();
  const opened = await state(b.p);
  assert.equal(opened.assets.length, 1);
  const reads = getPDFs();
  await reader.reload();
  await reader.locator('.textLayer span').first().waitFor();
  assert.equal(getPDFs(), reads, 'second open is local');
  const initial = '准确率为 70%。', left = '准确率为 81%。', right = '准确率为 92%。';
  const editorB = await noteEditor(reader);
  const noteStatus = reader.locator('.pp-panel').filter({ has: editorB }).locator('.pp-status').first();
  await writeNote(reader, editorB, initial);
  await eventually(async () => {
    const { status, edit } = await state(b.p);
    return status.phase === 'success' && status.verifiedEdit === edit;
  }, 'automatic note upload');
  await noteStatus.filter({ hasText: '已同步' }).waitFor();
  await reader.screenshot({ path: join(out, 'reader-saved.png') });
  await manual(a.p);
  assert.deepEqual((await state(a.p)).notes, [initial]);
  await automatic(a.p).click();
  await automatic(b.p).click();
  const firstReader = await a.context.newPage();
  const doc = (await state(a.p)).docs.find(d => d.fileVersion === cloud.items[0].document.fileVersion);
  await firstReader.goto(a.root + '/reader.html?item=' + doc.id);
  await firstReader.locator('.textLayer span').first().waitFor();
  const editorA = await noteEditor(firstReader);
  await writeNote(firstReader, editorA, left);
  await writeNote(reader, editorB, right);
  await noteStatus.filter({ hasText: '待同步' }).waitFor();
  assert.doesNotMatch(await noteStatus.innerText(), /已同步/);
  await firstReader.close();
  await reader.close();
  await shelf.close();
  await manual(a.p); await manual(b.p); await manual(a.p);
  const chosen = (await state(b.p)).notes[0];
  assert([left, right].includes(chosen), chosen);
  assert.deepEqual((await state(a.p)).notes, [chosen]);
  await button(b.p.locator('[data-tour=webdav]'), '查看').click();
  const dialog = b.p.getByRole('dialog');
  await dialog.getByText('当前', { exact: true }).waitFor();
  await screenshot(b.p, 'versions');
  await screenshot(b.p, 'versions-compact', 640, 'dark');
  await b.p.emulateMedia({ colorScheme: 'light' });
  const versions = await dialog.locator('.pp-saved-version-content').allTextContents();
  assert.deepEqual(new Set(versions.map(text => text.trim())), new Set([left, right]));
  await button(b.p, '换用另存的').click();
  const other = chosen === left ? right : left;
  await eventually(async () => (await state(b.p)).notes[0] === other, 'applying saved alternative');
  await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
  await manual(b.p); await manual(a.p);
  assert.deepEqual((await state(a.p)).notes, [other]);
  console.log('✓ two real note editors, concurrent changes, comparison and version restore');
  await automatic(b.p).click();
  await successful(b.p);
  await b.p.getByText('已换用这份内容', { exact: true }).first().waitFor({ state: 'hidden' });
  const popup = await b.context.newPage();
  await popup.setViewportSize({ width: 360, height: 640 });
  await popup.goto(b.root + '/popup.html');
  failPDF = true;
  await button(b.p, '全部').click();
  await button(b.p, '重试').waitFor();
  const partial = await state(b.p);
  assert.equal(partial.status.phase, 'partial');
  assert.equal(partial.assets.length, 1);
  assert.equal(partial.notes[0], other);
  await screenshot(b.p, 'partial', 760);
  const issue = button(popup, '1 个附件待重试');
  await issue.waitFor();
  await popup.locator('.pp-popup').screenshot({ path: join(out, 'popup-retry.png') });
  assert.equal(getPDFs(), reads + 1);
  failPDF = false;
  await eventually(async () => (await state(b.p)).assets.length === 2, 'automatic failed file retry');
  await successful(b.p);
  assert.equal(getPDFs(), reads + 2);
  await issue.waitFor({ state: 'hidden' });
  console.log('✓ on-demand library, failed download, retry, cache and full download');

  const c = await browser('backup');
  await connect(c.p);
  await button(c.p, '暂不上传').click();
  await button(c.p, '仅连接').click();
  await manual(c.p);
  assert.equal((await state(c.p)).assets.length, 0, 'manual sync respects on-demand mode');
  const countBeforeBackup = getPDFs();
  const download = c.p.waitForEvent('download');
  await button(c.p, '导出').click();
  const zip = await (await download).path();
  const entries = unzipSync(await readFile(zip));
  assert.equal(Object.keys(entries).filter(name => name.endsWith('.pdf')).length, 2);
  const manifest = JSON.parse(Buffer.from(entries['manifest.json']).toString());
  assert(manifest.complete);
  assert(!manifest.databases[0].stores.meta.some(row => /^transfer-(sync|secret|connections)/.test(row.key)));
  assert.equal(getPDFs() - countBeforeBackup, 2);
  assert.equal((await state(c.p)).assets.length, 2);
  // A second device can have saved results for only part of the overview
  // template and no local model. Missing cards must not shimmer forever.
  const item = (await state(c.p)).items.find(row => row.document);
  await c.p.evaluate(async ({ documentId, fileVersion }) => {
    const db = await new Promise(ok => { const req = indexedDB.open('paperpane'); req.onsuccess = () => ok(req.result); });
    const tx = db.transaction('meta', 'readwrite');
    const results = { gist: { state: 'completed', content: { output: 'markdown', markdown: '已保存的概览' } } };
    tx.objectStore('meta').put({ key: 'ai-v1:' + documentId + ':' + fileVersion, value: {
      revision: 'saved', cards: [], attempts: [], sessions: [], explanationWindows: [], activeOverviewId: 'saved',
      overviews: [{ id: 'saved', signature: 'fixture', createdAt: new Date().toISOString(), results, attempts: [] }],
    } });
    await new Promise((ok, fail) => { tx.oncomplete = ok; tx.onabort = fail; });
    db.close();
  }, item.document);
  const overview = await c.context.newPage();
  await overview.emulateMedia({ reducedMotion: 'no-preference' });
  await overview.goto(c.root + '/reader.html?item=' + item.id);
  await overview.locator('.textLayer span').first().waitFor();
  if (!await overview.locator('.pp-ov').isVisible()) await overview.locator('[aria-label="概览"]').first().click();
  await overview.getByText('已保存的概览', { exact: true }).first().waitFor();
  await overview.screenshot({ path: join(out, 'offline-overview.png') });
  assert.equal(await overview.locator('.pp-ov .pp-skeleton').count(), 0, 'no perpetual loading on a device without a model');
  await c.context.close();
  console.log('✓ complete ZIP on a third device fetches both cloud-only PDFs, excludes credentials');

  delay = 1000;
  await button(b.p, '同步').click();
  await button(b.p, '取消').waitFor();
  await b.p.getByText('通用', { exact: true }).first().click();
  assert.equal((await state(b.p)).status.phase, 'running');
  await eventually(async () => (await state(b.p)).status.phase === 'success', 'manual sync after leaving settings');
  await b.p.getByText('同步与备份', { exact: true }).first().click();
  await b.worker.evaluate(() => chrome.alarms.create('paperpane-sync', { when: Date.now() + 250 }));
  const group = b.p.locator('[data-tour=webdav]');
  const cancelled = group.getByText('同步已取消', { exact: true });
  const cancel = button(b.p, '取消');
  await cancel.waitFor();
  // Simulate a long synchronous merge on the MV3 worker. The settings
  // page must still be able to revoke this job and unlock its controls.
  const blocked = b.worker.evaluate(() => {
    const end = performance.now() + 2500;
    while (performance.now() < end) {}
  });
  await wait(100);
  const startCancel = Date.now();
  await cancel.click();
  await cancelled.waitFor();
  await group.getByRole('button', { name: '修改', disabled: false }).waitFor();
  assert(await button(b.p, '断开').isEnabled());
  assert(await automatic(b.p).isEnabled());
  const elapsed = Date.now() - startCancel;
  console.log('cancel while worker is busy, controls enabled in', elapsed, 'ms');
  await blocked;
  assert(elapsed < 1200, 'cancel should not wait for the busy worker');
  await wait(1200);
  assert.equal((await state(b.p)).status.phase, 'idle');
  delay = 0;
  stallNext = true;
  await button(b.p, '同步').click();
  await eventually(() => stalled, 'server waiting for cancellation');
  const networkStart = Date.now();
  await cancel.click();
  await cancelled.waitFor();
  await eventually(() => !stalled, 'cancel stops outstanding WebDAV request', 2000);
  console.log('cancel closed stalled DAV request and unlocked UI within', Date.now() - networkStart, 'ms');
  await screenshot(b.p, 'cancelled');
  failSync = true;
  await button(b.p, '同步').click();
  await button(b.p, '重试').waitFor();
  await button(popup, '同步失败').waitFor();
  await screenshot(b.p, 'failure');
  await screenshot(b.p, 'failure-compact', 640);
  assert.equal((await state(b.p)).status.phase, 'failed');
  failSync = false;
  await button(b.p, '重试').click();
  await successful(b.p);
  await button(popup, '同步失败').waitFor({ state: 'hidden' });
  await popup.close();
  console.log('✓ editor and popup status, navigation, alarm cancellation and manual retry');
  limited = true;
  await button(b.p, '同步').click();
  await button(b.p, '重试').waitFor();
  const retryAfter = (await state(b.p)).status.retryAfter;
  assert(retryAfter > Date.now());
  const attempts = requests.filter(r => r.includes('writers.json')).length;
  await button(b.p, '重试').click();
  await b.p.getByText(/请在 .* 后重试/).first().waitFor();
  limited = false;
  await wait(Math.max(0, retryAfter - Date.now() - 100));
  assert.equal(requests.filter(r => r.includes('writers.json')).length, attempts, 'no early manual or automatic retry');
  await successful(b.p);
  console.log('✓ 429 holds both manual and automatic requests until Retry-After');
  await automatic(b.p).click();
  await eventually(async () => !await b.worker.evaluate(() => chrome.alarms.get('paperpane-sync')), 'alarm cleared');
  await button(b.p, '断开').click();
  await b.p.getByLabel('WebDAV 地址').waitFor();
  assert.equal((await state(b.p)).assets.length, 2);
  delay = 4500;
  await automatic(a.p).click();
  await button(a.p, '取消').waitFor();
  await a.context.close();
  delay = 0;
  const reopened = await browser('a', extension, false);
  await successful(reopened.p);
  assert.equal((await state(reopened.p)).notes[0], other);
  console.log('✓ worker interruption and restart with the same profile');
  if (process.env.PAPERPANE_BASELINE) {
    const old = await browser('before', upgradePath, false);
    await button(old.p, '同步').click();
    await eventually(async () => (await state(old.p)).status.phase === 'success', 'original extension reads V2');
    assert.deepEqual((await state(old.p)).notes, [other]);
    await old.context.close();
    // Keep the unpacked path and profile intact, exactly as an upgrade does.
    await rm(upgradePath, { recursive: true, force: true });
    await cp(extension, upgradePath, { recursive: true });
    const upgraded = await browser('before', upgradePath, false);
    assert.equal(upgraded.root, old.root);
    // Chromium can keep the old worker if an unpacked folder is simply
    // replaced on disk. Reload it through the temporary profile's extension UI.
    const management = await upgraded.context.newPage();
    await management.goto('chrome://extensions');
    const developer = management.locator('#devMode');
    if (await developer.getAttribute('aria-checked') !== 'true') await developer.click();
    const item = management.locator('extensions-item').filter({ hasText: 'Paperpane' }).first();
    await item.locator('#dev-reload-button').click();
    await management.getByRole('alert').filter({ hasText: /Reloaded|已重新加载/ }).waitFor();
    const p = await upgraded.context.newPage();
    await p.goto(upgraded.root + '/options.html#sync');
    await automatic(p).waitFor();
    assert.equal(await automatic(p).getAttribute('aria-checked'), 'false');
    assert.equal(await button(p, '全部').getAttribute('aria-pressed'), 'true');
    await manual(p);
    const retained = await state(p);
    assert.equal(retained.assets.length, 2);
    assert.deepEqual(retained.notes, [other]);
    console.log('✓ original extension reads the library, in-place upgrade retains files, notes and preferences');
  }
  console.log('✓ disconnect preserves files');
}

try {
  if (!process.env.PAPERPANE_MODELS_ONLY) await libraryFlow();
  await modelVaultBrowser({ browser, connect, button, files, screenshot, eventually });
  assert.deepEqual(errors, []);
  console.log('✓ no uncaught browser errors');
} catch (error) {
  for (const ctx of contexts) for (const p of ctx.pages()) {
    if (!p.url().includes('extension://')) continue;
    if (p.url().includes('/options.html')) await p.screenshot({ path: join(out, 'failed-' + contexts.indexOf(ctx) + '.png') }).catch(() => {});
    console.error(p.url().split('/').at(-1), (await p.locator('body').innerText()).slice(0, 350));
    if (p.url().includes('/options.html')) console.error((await state(p)).status);
  }
  console.error(errors, requests.slice(-8));
  throw error;
} finally {
  await Promise.all(contexts.map(context => context.close()));
  server.closeAllConnections();
  server.close();
  await rm(profiles, { force: true, recursive: true });
}
