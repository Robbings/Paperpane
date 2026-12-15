import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { unzipSync, strFromU8, zipSync } from 'fflate';
const { chromium } = await import(
  process.env.PAPERPANE_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PAPERPANE_PLAYWRIGHT_MODULE).href : 'playwright'
);
const out = resolve('backups/data-sync-validation');
await mkdir(out, { recursive: true });
const pdf = await PDFDocument.create(),
  font = await pdf.embedFont(StandardFonts.Helvetica);
for (let i = 0; i < 2; i++) {
  const p = pdf.addPage([400, 500]);
  p.drawText('Zotero integration fixture', { x: 30, y: 420, size: 16, font });
  p.drawText('Selected text for cross-page annotations', { x: 30, y: 380, size: 10, font });
}
const pdfBytes = Buffer.from(await pdf.save()),
  hash = createHash('md5').update(pdfBytes).digest('hex');
const fixtures = new Map();
function fixture(key, data, version = 1) {
  const value = { key, version, data: { ...data, key, version } };
  fixtures.set(key, value);
  return value;
}
fixture('PAPER001', {
  itemType: 'journalArticle',
  title: 'Zotero 测试论文',
  creators: [{ creatorType: 'author', name: 'Test Author' }],
  date: '2025',
  DOI: '10.1234/test',
  tags: [{ tag: 'Zotero 标签' }],
  collections: ['COLLECT1'],
});
fixture('PAPER002', {
  itemType: 'journalArticle',
  title: '无附件论文',
  creators: [{ creatorType: 'author', name: 'Metadata Author' }],
  date: '2024',
  DOI: '10.1234/metadata',
  abstractNote: '无附件摘要',
  tags: [{ tag: '无附件标签' }],
  collections: [],
});
fixture('PDF00001', {
  itemType: 'attachment',
  parentItem: 'PAPER001',
  title: 'PDF',
  contentType: 'application/pdf',
  filename: 'fixture.pdf',
  md5: hash,
  linkMode: 'imported_file',
});
fixture('NOTE0001', { itemType: 'note', parentItem: 'PAPER001', note: '<p>原始中文笔记</p>' });
fixture('NOTE0002', { itemType: 'note', parentItem: 'PAPER002', note: '<p>无附件笔记</p>' });
fixture('ANNO0001', {
  itemType: 'annotation',
  parentItem: 'PDF00001',
  annotationType: 'highlight',
  annotationText: '跨页原文',
  annotationComment: '中文评论',
  annotationColor: '#ffd400',
  annotationPosition: JSON.stringify({ pageIndex: 0, rects: [[30, 400, 180, 420]], nextPageRects: [[30, 400, 160, 420]] }),
});
let annotationWrites = 0,
  storageUploads = 0,
  loseRegistration = false;
const uploadPending = new Map();
const davFiles = new Map(),
  dirs = new Set(['/root/', '/root/zotero/']);
davFiles.set('/root/zotero/PDF00001.zip', Buffer.from(zipSync({ 'fixture.pdf': new Uint8Array(pdfBytes) })));
davFiles.set('/root/zotero/PDF00001.prop', Buffer.from('<properties/>'));
const server = http.createServer(async (req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname),
    chunks = [];
  for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks);
  const etag = davFiles.has(path) ? '"' + createHash('sha256').update(davFiles.get(path)).digest('hex') + '"' : undefined;
  if (req.headers.authorization !== 'Basic ' + Buffer.from('test:password').toString('base64')) {
    res.writeHead(401).end();
    return;
  }
  if (req.method === 'MKCOL') {
    const dir = path.replace(/\/*$/, '/');
    if (dirs.has(dir)) res.writeHead(405).end();
    else {
      dirs.add(dir);
      res.writeHead(201).end();
    }
    return;
  }
  if (req.method === 'PUT') {
    if (
      (req.headers['if-none-match'] === '*' && davFiles.has(path)) ||
      (req.headers['if-match'] && req.headers['if-match'] !== etag)
    ) {
      res.writeHead(412).end();
      return;
    }
    davFiles.set(path, body);
    res.writeHead(201, { ETag: '"' + createHash('sha256').update(body).digest('hex') + '"' }).end();
    return;
  }
  if (req.method === 'GET') {
    if (!davFiles.has(path)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { ETag: etag, 'Content-Length': davFiles.get(path).length });
    res.end(davFiles.get(path));
    return;
  }
  if (req.method === 'DELETE') {
    davFiles.delete(path);
    res.writeHead(204).end();
    return;
  }
  if (req.method === 'PROPFIND') {
    const prefix = path.replace(/\/*$/, '/');
    const children = [...davFiles.keys()].filter((k) => k.startsWith(prefix) && !k.slice(prefix.length).includes('/'));
    res.writeHead(207, { 'Content-Type': 'application/xml;charset=utf-8' });
    res.end(
      '<d:multistatus xmlns:d="DAV:">' +
        children.map((p) => '<d:response><d:href>' + p + '</d:href></d:response>').join('') +
        '</d:multistatus>',
    );
    return;
  }
  res.writeHead(405).end();
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const davUrl = `http://127.0.0.1:${server.address().port}/root/`;
const contexts = [],
  errors = [],
  profiles = await mkdtemp(resolve(out, 'profile-'));
async function context() {
  const extension = resolve(process.env.PAPERPANE_EXTENSION ?? '.output/chrome-mv3');
  const c = await chromium.launchPersistentContext(resolve(profiles, String(contexts.length)), {
    executablePath: process.env.PAPERPANE_CHROMIUM,
    headless: true,
    viewport: { width: 1440, height: 1000 },
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      '--disable-background-networking',
      `--disable-extensions-except=${extension}`,
      `--load-extension=${extension}`,
    ],
  });
  contexts.push(c);
  c.setDefaultTimeout(15000);
  c.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)));
  await routes(c);
  const worker = c.serviceWorkers()[0] ?? (await c.waitForEvent('serviceworker'));
  return { c, root: `chrome-extension://${new URL(worker.url()).host}` };
}
async function routes(c) {
  await c.route('https://storage.test/upload', async (route) => {
    assert.equal(route.request().headers().authorization, undefined);
    storageUploads++;
    await route.fulfill({ status: 201, body: '' });
  });
  await c.route('https://api.zotero.org/**', async (route) => {
    const request = route.request(),
      url = new URL(request.url()),
      path = url.pathname;
    assert.equal(request.headers().authorization, 'Bearer test-zotero-key');
    const json = (value, status = 200, headers = {}) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value), headers });
    if (path === '/keys/current')
      return json({
        userID: 123,
        username: 'fixture',
        access: { user: { library: true, files: true, notes: true, write: true } },
      });
    if (path === '/users/123/collections')
      return json([
        { key: 'COLLECT1', version: 1, data: { name: '测试分类', parentCollection: false } },
        { key: 'SUBCOL01', version: 1, data: { name: '子分类', parentCollection: 'COLLECT1' } },
      ]);
    if (path === '/users/123/items' && request.method() === 'GET')
      return json(
        (url.searchParams.get('itemKey') ?? '')
          .split(',')
          .map((key) => fixtures.get(key))
          .filter(Boolean),
      );
    if (path.endsWith('/items/top'))
      return json([fixtures.get('PAPER001'), fixtures.get('PAPER002')], 200, { 'Total-Results': '2' });
    const children = path.match(/\/items\/([A-Z0-9]{8})\/children$/);
    if (children) return json([...fixtures.values()].filter((i) => i.data.parentItem === children[1]));
    const file = path.match(/\/items\/([A-Z0-9]{8})\/file$/);
    if (file) {
      const item = fixtures.get(file[1]);
      if (request.method() === 'GET')
        return route.fulfill({ contentType: 'application/pdf', body: pdfBytes, headers: { ETag: hash } });
      const params = new URLSearchParams(request.postData());
      if (params.has('upload')) {
        item.data.md5 = uploadPending.get(file[1]);
        item.version++;
        item.data.version = item.version;
        if (loseRegistration) {
          loseRegistration = false;
          return route.abort('failed');
        }
        return route.fulfill({ status: 204, body: '' });
      }
      uploadPending.set(file[1], params.get('md5'));
      return json({
        url: 'https://storage.test/upload',
        contentType: 'multipart/form-data; boundary=fixture',
        prefix: 'PREFIX',
        suffix: 'SUFFIX',
        uploadKey: 'upload-token',
      });
    }
    const itemPath = path.match(/\/items\/([A-Z0-9]{8})$/);
    if (itemPath) return fixtures.has(itemPath[1]) ? json(fixtures.get(itemPath[1])) : json({}, 404);
    if (path === '/users/123/items' && request.method() === 'POST') {
      const data = request.postDataJSON()[0],
        old = fixtures.get(data.key);
      if (data.key && data.version === undefined)
        return json({
          failed: {
            0: {
              code: 400,
              message: "Either If-Unmodified-Since-Version or 'version' property must be provided for 'key'-based writes",
            },
          },
        });
      if (!old && data.version !== 0)
        return json({ failed: { 0: { code: 412, message: 'new item must use version zero' } } });
      if (old && data.version !== old.version) return json({ failed: { 0: { code: 412, message: 'version mismatch' } } });
      if (data.itemType === 'annotation') annotationWrites++;
      const value = fixture(data.key, { ...old?.data, ...data }, (old?.version ?? 0) + 1);
      return json({ successful: { 0: value } });
    }
    return json({ message: 'unknown route ' + path }, 404);
  });
}
async function davConnect(page) {
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  await page.getByLabel('WebDAV 地址', { exact: true }).fill(davUrl);
  await page.getByLabel('WebDAV 用户名', { exact: true }).fill('test');
  await page.getByLabel('WebDAV 密码', { exact: true }).fill('password');
  await page.getByRole('button', { name: '连接', exact: true }).first().click();
  await page.getByRole('button', { name: '暂不上传' }).click();
  await page.getByRole('button', { name: '仅连接' }).click();
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: '同步', exact: true }).waitFor();
}
async function snapshot(page) {
  return page.evaluate(async () => {
    const db = await new Promise((ok, no) => {
      const r = indexedDB.open('paperpane');
      r.onsuccess = () => ok(r.result);
      r.onerror = () => no(r.error);
    });
    const get = (n) =>
      new Promise((ok) => {
        const r = db.transaction(n).objectStore(n).getAll();
        r.onsuccess = () => ok(r.result);
      });
    const value = {
      documents: await get('documents'),
      items: await get('libraryItems'),
      annotations: await get('annotations'),
      tags: await get('libraryTags'),
      meta: await get('meta'),
    };
    db.close();
    return value;
  });
}
async function openImport(page) {
  await page.getByRole('button', { name: '导入', exact: true }).click();
  await page.getByRole('menuitem', { name: '从 Zotero 导入…', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '从 Zotero 导入', exact: true });
  await dialog.getByRole('checkbox', { name: 'Zotero 测试论文', exact: true }).waitFor();
  return dialog;
}
try {
  const first = await context(),
    settings = await first.c.newPage();
  await settings.goto(first.root + '/options.html#sync');
  await settings.getByRole('button', { name: '稍后', exact: true }).click();
  await settings.getByRole('button', { name: '稍后', exact: true }).waitFor({ state: 'detached' });
  await davConnect(settings);
  await settings.getByText('Zotero 附件', { exact: true }).waitFor({ timeout: 15000 });
  await settings.getByLabel('Zotero API Key', { exact: true }).fill('test-zotero-key');
  await settings.getByRole('button', { name: '连接', exact: true }).last().click();
  await settings.getByText('已连接 · 可导入导出', { exact: true }).waitFor();
  await settings.screenshot({ path: resolve(out, 'settings.png') });
  const library = await first.c.newPage();
  await library.goto(first.root + '/library.html');
  const dialog = await openImport(library);
  await dialog.getByRole('checkbox', { name: 'Zotero 测试论文', exact: true }).check();
  await dialog.getByRole('checkbox', { name: '无附件论文', exact: true }).check();
  await dialog.screenshot({ path: resolve(out, 'zotero-picker.png') });
  await dialog.getByRole('button', { name: '导入', exact: true }).click();
  await dialog.getByText('已导入 2 篇', { exact: true }).waitFor({ timeout: 15000 });
  await dialog.getByRole('button', { name: '关闭', exact: true }).last().click();
  let data = await snapshot(library);
  assert.equal(data.documents.length, 1);
  assert.equal(data.items.length, 2);
  assert.equal(data.annotations.length, 1);
  assert.equal(data.annotations[0].anchor.pages.length, 2);
  assert.equal(data.annotations[0].comment, '中文评论');
  const metaOnly = data.items.find((i) => i.title === '无附件论文');
  assert.equal(metaOnly.doi, '10.1234/metadata');
  assert.equal(metaOnly.year, 2024);
  assert.match(metaOnly.shortNote, /无附件笔记/);
  assert.ok(data.tags.find((t) => t.label === '无附件标签'));
  const imported = data.items.find((i) => i.title === 'Zotero 测试论文');
  async function exportSelected() {
    await library.getByRole('checkbox', { name: /选择「Zotero 测试论文」/ }).check();
    await library.getByRole('button', { name: '导出', exact: true }).click();
    await library.getByRole('menuitem', { name: '导出到 Zotero…', exact: true }).click();
    const d = library.getByRole('dialog', { name: '导出到 Zotero', exact: true });
    await d.getByRole('button', { name: '导出', exact: true }).click();
    await d.waitFor({ state: 'detached', timeout: 30000 });
    await library.getByText('已导出 1 篇', { exact: true }).last().waitFor();
  }
  const initialSize = fixtures.size;
  await exportSelected();
  assert.equal(annotationWrites, 1);
  assert.equal(fixtures.size, initialSize, 'roundtrip must not duplicate imported notes');
  assert.ok(JSON.parse(fixtures.get('ANNO0001').data.annotationPosition).nextPageRects);
  await exportSelected();
  assert.equal(fixtures.size, initialSize);
  assert.equal(annotationWrites, 2);
  const download = settings.waitForEvent('download');
  await settings.getByRole('button', { name: '导出', exact: true }).click();
  const backup = await download;
  const backupPath = resolve(out, 'backup.zip');
  await backup.saveAs(backupPath);
  const files = unzipSync(await readFile(backupPath)),
    manifest = strFromU8(files['manifest.json']);
  assert.doesNotMatch(manifest, /test-zotero-key|"password":"password"/);
  assert.match(manifest, /zotero-note/);
  assert.ok(Object.keys(files).some((n) => n.endsWith('.pdf')));
  await settings.getByRole('button', { name: '备份', exact: true }).click();
  await settings.getByText('云备份已保存', { exact: true }).waitFor({ timeout: 30000 });
  assert.ok([...davFiles.keys()].some((p) => p.startsWith('/root/paperpane/backups/')));
  await settings
    .locator('.pp-set-row')
    .filter({ has: settings.getByText('云备份', { exact: true }) })
    .getByRole('button', { name: '恢复', exact: true })
    .click();
  const cloudPicker = settings.getByRole('dialog', { name: '选择云备份', exact: true });
  await cloudPicker
    .getByRole('listitem')
    .filter({ hasText: /\.zip/ })
    .getByRole('button', { name: '恢复', exact: true })
    .first()
    .click();
  const cloudRestore = settings.getByRole('dialog', { name: '恢复备份', exact: true });
  await cloudRestore.getByRole('button', { name: '合并恢复', exact: true }).click();
  await settings.getByText(/已恢复 \d+ 条/).waitFor({ timeout: 30000 });
  assert.equal((await snapshot(settings)).documents.length, 1);

  await settings.getByRole('button', { name: '同步', exact: true }).click();
  await settings.getByText('已同步', { exact: true }).last().waitFor({ timeout: 30000 });
  assert.ok(davFiles.has('/root/paperpane/sync-v2/writers.json'));
  const second = await context(),
    settings2 = await second.c.newPage();
  await settings2.goto(second.root + '/options.html#sync');
  await settings2.getByRole('button', { name: '稍后', exact: true }).click();
  await settings2.getByRole('button', { name: '稍后', exact: true }).waitFor({ state: 'detached' });
  await settings2.locator('input[type=file][accept*=zip]').setInputFiles(backupPath);
  const restore = settings2.getByRole('dialog', { name: '恢复备份', exact: true });
  await restore.getByRole('button', { name: '合并恢复', exact: true }).click();
  await settings2.getByText(/已恢复 \d+ 条/).waitFor({ timeout: 30000 });
  const restored = await snapshot(settings2);
  assert.equal(restored.documents.length, 1);
  assert.equal(restored.annotations.length, 1);
  assert.equal(restored.items.length, 2);
  assert.match(restored.items.find((i) => i.id === imported.id).shortNote, /原始中文笔记/);
  await settings2.reload();
  await settings2.getByRole('heading', { name: 'WebDAV 同步', exact: true }).waitFor();
  await davConnect(settings2);
  await settings2.getByRole('button', { name: '同步', exact: true }).click();
  await settings2.getByText('已同步', { exact: true }).last().waitFor({ timeout: 30000 });

  // Simulate a successful remote registration whose HTTP response never reaches Paperpane.
  await library.evaluate(async (id) => {
    const db = await new Promise((ok) => {
      const r = indexedDB.open('paperpane');
      r.onsuccess = () => ok(r.result);
    });
    await new Promise((ok) => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').delete('zotero-map:123:' + id);
      tx.oncomplete = ok;
    });
    db.close();
  }, imported.id);
  loseRegistration = true;
  await library.getByRole('checkbox', { name: /选择「Zotero 测试论文」/ }).check();
  await library.getByRole('button', { name: '导出', exact: true }).click();
  await library.getByRole('menuitem', { name: '导出到 Zotero…', exact: true }).click();
  const retry = library.getByRole('dialog', { name: '导出到 Zotero', exact: true });
  await retry.getByRole('button', { name: '导出', exact: true }).click();
  await retry.getByRole('button', { name: '重试失败的', exact: true }).waitFor({ timeout: 30000 });
  const countAfterFailure = fixtures.size;
  await retry.getByRole('button', { name: '重试失败的', exact: true }).click();
  await retry.waitFor({ state: 'detached', timeout: 30000 });
  await library.getByText('已导出 1 篇', { exact: true }).last().waitFor();
  assert.equal(storageUploads, 1, 'registration retry must not upload the same file twice');
  assert.ok(fixtures.size >= countAfterFailure);
  assert.deepEqual(errors, []);
  console.log(
    'PASS Zotero native cross-page roundtrip and no duplicates; no-PDF metadata/notes/tags; local backup worker, clean-profile restore, cloud backup and restore, two-profile WebDAV sync; lost upload response retry',
  );
} catch (e) {
  for (const c of contexts)
    for (const p of c.pages()) {
      console.log(
        'PAGE',
        p.url(),
        (
          await p
            .locator('body')
            .innerText()
            .catch(() => '')
        ).slice(0, 5000),
      );
      await p.screenshot({ path: resolve(out, 'failure-' + contexts.indexOf(c) + '.png') }).catch(() => {});
    }
  throw e;
} finally {
  for (const c of contexts) await c.close();
  await rm(profiles, { recursive: true, force: true });
  await new Promise((ok) => server.close(ok));
}
