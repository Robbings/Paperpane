import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AnnotationDatabase, NoteDatabase, WebDavClient, canonical, cloneDevice, device, flatten, markSyncEdit, memoryDav, readSyncedFile } from './helpers/sync-v2.mjs';

Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });

async function library(t, stale = false) {
  const server = memoryDav(undefined, stale), devices = [];
  async function join() {
    const d = await device(String(devices.length + 1), server);
    devices.push(d);
    return d;
  }
  t.after(() => Promise.all(devices.flatMap(d => [d.store.close(), d.conn.close()])));
  return { server, join, a: await join(), b: await join() };
}

function intercept(server, hook) {
  const send = server.fetcher;
  server.fetcher = async (url, options) => {
    const result = await hook(new URL(url).pathname, options);
    return result ?? send(url, options);
  };
  return () => { server.fetcher = send; };
}

async function pdf(d, name = 'paper', syncScope = 'record-and-file') {
  const content = '%PDF-' + name;
  const sha256 = createHash('sha256').update(content).digest('hex');
  return (await d.store.commitImport({
    blob: new Blob([content]), sha256, filename: name + '.pdf', pageCount: 2, syncScope,
  })).document;
}

const assets = async d => {
  const db = await d.store.open();
  return new Promise((ok, fail) => {
    const r = db.transaction('assets').objectStore('assets').getAllKeys();
    r.onsuccess = () => ok(r.result);
    r.onerror = () => fail(r.error);
  });
};

for (const [path, status] of [['changes/', 503], ['changes/', 200], ['heads/', 503], ['heads/', 200], ['writers.json', 429], ['writers.json', 200]]) {
  test('a failed or corrupt read never reports success: ' + path + ' ' + status, async t => {
    const { a, b, server } = await library(t);
    await a.note('x', 'before'); await a.sync(); await b.sync();
    const previous = await b.conn.status();
    await a.note('x', 'after'); await a.sync();
    const release = intercept(server, (p, o) => {
      if (o.method === 'GET' && p.includes(path)) return new Response('corrupt', { status });
    });
    await assert.rejects(b.sync());
    assert.equal((await b.conn.status()).phase, 'failed');
    assert.equal((await b.conn.status()).lastSuccess, previous.lastSuccess);
    assert.equal(await b.getNote('x'), 'before');
    release(); await b.sync();
    assert.equal(await b.getNote('x'), 'after');
  });
}

test('revoking a busy job fences late writes without losing local edits or cancelling its successor', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'original'); await a.sync();
  const { lastSuccess } = await a.conn.status();
  const { generation } = await a.conn.session();
  await a.note('x', 'changed');
  const writes = server.log.PUT;
  const restore = a.store.restore.bind(a.store);
  a.store.restore = async (...args) => {
    await a.conn.cancelSync(generation, 'old');
    assert.equal((await a.conn.status()).phase, 'idle');
    assert.equal((await a.conn.status()).lastSuccess, lastSuccess);
    await assert.rejects(a.conn.finish({ generation, job: 'old' }, { phase: 'success' }), { name: 'AbortError' });
    return restore(...args);
  };
  // No abort message has reached the worker. Its transaction must still fail.
  await assert.rejects(a.sync(undefined, { job: 'old' }), { name: 'AbortError' });
  assert.equal(server.log.PUT, writes);
  assert.equal((await a.conn.status()).message, '同步已取消');
  assert.equal(await a.getNote('x'), 'changed');
  a.store.restore = async (...args) => {
    await a.conn.cancelSync(generation, 'old');
    assert.equal((await a.conn.status()).job, 'new');
    return restore(...args);
  };
  await a.sync(undefined, { job: 'new' });
  await b.sync();
  assert.equal(await b.getNote('x'), 'changed');
});

test('loss of an existing remote library stops publication and protects local edits', async t => {
  const { a, server } = await library(t);
  await a.note('x', 'v1'); await a.sync();
  server.files.clear();
  await a.note('x', 'v2');
  const writes = server.log.PUT;
  await assert.rejects(a.sync());
  assert.equal(server.log.PUT, writes);
  assert.equal(await a.getNote('x'), 'v2');
  assert.equal((await a.conn.status()).phase, 'failed');
});

test('an edit made while publishing stays pending until the next round', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'one'); await a.sync(); await b.sync();
  await a.note('x', 'two');
  const previous = await a.conn.status();
  const release = intercept(server, async (p, o) => {
    if (o.method === 'PUT' && p.includes('/changes/')) {
      release();
      await a.note('x', 'three');
    }
  });
  await a.sync();
  assert.equal((await a.conn.status()).phase, 'idle');
  assert.equal((await a.conn.status()).lastSuccess, previous.lastSuccess);
  await b.sync();
  assert.equal(await b.getNote('x'), 'two');
  await a.sync(); await b.sync();
  assert.equal(await b.getNote('x'), 'three');
});

test('two edits to the same number never concatenate, even on a third device', async t => {
  const { a, b, join } = await library(t);
  const x = '准确率为 81%。', y = '准确率为 92%。';
  await a.note('x', '准确率为 70%。'); await a.sync(); await b.sync();
  await a.note('x', x); await b.note('x', y);
  await a.sync(); await b.sync(); await a.sync();
  const c = await join(); await c.sync();
  const chosen = await a.getNote('x');
  assert.ok([x, y].includes(chosen), chosen);
  for (const d of [a, b, c]) {
    assert.equal(await d.getNote('x'), chosen);
    assert.deepEqual(new Set(await d.versionValues()), new Set([x, y]));
  }
});

test('different paragraphs still combine and do not generate spurious versions', async t => {
  const { a, b } = await library(t);
  await a.note('x', 'first\n\nsecond'); await a.sync(); await b.sync();
  await a.note('x', 'left\n\nsecond'); await b.note('x', 'first\n\nright');
  await a.sync(); await b.sync(); await a.sync();
  for (const d of [a, b]) {
    assert.equal(await d.getNote('x'), 'left\n\nright');
    assert.equal(await d.versions(), 0);
  }
});

test('one missing remote PDF cannot block notes or other PDFs, retry fetches only the missing file', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'before'); await a.sync(); await b.sync();
  const broken = await pdf(a), valid = await pdf(a, 'ok');
  await a.note('x', 'after'); await a.sync();
  const release = intercept(server, (p, o) => {
    if (p.endsWith(broken.file.sha256 + '.pdf') && o.method === 'GET') return new Response('', { status: 404 });
  });
  const result = await b.sync();
  assert.equal(result.failedFiles, 1);
  assert.equal((await b.conn.status()).phase, 'partial');
  assert.equal(await b.getNote('x'), 'after');
  assert.deepEqual(await assets(b), [valid.file.sha256]);
  release();
  const urls = [];
  intercept(server, (p, o) => { if (p.endsWith('.pdf') && o.method === 'GET') urls.push(p); });
  await b.sync();
  assert.equal((await b.conn.status()).phase, 'success');
  assert.equal(urls.length, 1);
  assert.ok(urls[0].endsWith(broken.file.sha256 + '.pdf'));
});

test('failed PDF upload does not withhold a new note from another device', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'before'); await a.sync(); await b.sync();
  await pdf(a); await a.note('x', 'after');
  const release = intercept(server, (p, o) => {
    if (p.endsWith('.pdf') && o.method === 'PUT') return new Response('', { status: 507 });
  });
  await a.sync();
  assert.equal((await a.conn.status()).phase, 'partial');
  await b.sync();
  assert.equal(await b.getNote('x'), 'after');
  release(); await a.sync(); await b.sync();
  assert.equal((await assets(b)).length, 1);
});

test('empty directory listings do not cause confirmed attachments to be uploaded again', async t => {
  const { a, b, server } = await library(t, true);
  await pdf(a); await a.sync(); await b.sync();
  let uploads = 0;
  intercept(server, (p, o) => { if (p.endsWith('.pdf') && o.method === 'PUT') uploads++; });
  await a.sync(); await b.sync();
  assert.equal(uploads, 0);
});

test('a permanent deletion does not download a hidden file again, even on fresh devices', async t => {
  const { a, b, join, server } = await library(t);
  await pdf(a); await a.sync(); await b.sync();
  const item = (await a.store.snapshot()).databases[0].stores.libraryItems[0];
  const db = await a.store.open(), tx = db.transaction(['libraryItems', 'meta'], 'readwrite');
  markSyncEdit(tx);
  tx.objectStore('libraryItems').put({ ...item, trashedAt: new Date().toISOString(), inLibrary: false });
  await new Promise(resolve => { tx.oncomplete = resolve; });
  await a.sync(); await b.sync(); await a.store.purge({ papers: [item.id] });
  let gets = 0;
  intercept(server, (p, o) => { if (p.endsWith('.pdf') && o.method === 'GET') gets++; });
  await a.sync(); await b.sync(); await b.sync();
  const c = await join(); await c.sync();
  for (const d of [a, b, c]) {
    assert.equal((await d.store.list()).length, 0);
    assert.deepEqual(await assets(d), []);
  }
  assert.equal(gets, 0);
});

test('a remote purge removes orphaned note images and keeps shared images', async t => {
  const { a, b, join } = await library(t);
  const doc = await pdf(a);
  const put = async name => {
    const hash = createHash('sha256').update(name).digest('hex');
    await a.store.files.put({ id: 'note-image:' + hash, sha256: hash, blob: new Blob([name]), createdAt: doc.createdAt });
    return hash;
  };
  const shared = await put('shared'), exclusive = await put('exclusive');
  await a.note(doc.id, '![a](paperpane-asset:' + shared + ') ![b](paperpane-asset:' + exclusive + ')');
  await a.note('another', '![a](paperpane-asset:' + shared + ')');
  await a.sync(); await b.sync();
  assert.equal((await assets(b)).length, 3);
  const [item] = (await a.store.snapshot()).databases[0].stores.libraryItems;
  const tx = (await a.store.open()).transaction(['libraryItems', 'meta'], 'readwrite');
  markSyncEdit(tx);
  tx.objectStore('libraryItems').put({ ...item, trashedAt: new Date().toISOString(), inLibrary: false });
  await new Promise(resolve => { tx.oncomplete = resolve; });
  await a.store.purge({ papers: [item.id] });
  await a.sync(); await b.sync();
  const c = await join(); await c.sync();
  for (const d of [a, b, c]) assert.deepEqual(await assets(d), ['note-image:' + shared], d.name);
});

test('a change listed before its pointer is published is not mistaken for a rollback', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'one'); await a.sync(); await b.sync();
  await a.note('x', 'two');
  // A background read may land between another writer's change and pointer PUTs.
  const release = intercept(server, async (p, o) => {
    if (o.method === 'PUT' && p.includes('/heads/')) {
      release();
      await b.sync();
      assert.equal(await b.getNote('x'), 'two');
    }
  });
  await a.sync();
  await b.sync();
  assert.equal(await b.getNote('x'), 'two');
  const reads = server.log.GET;
  await b.sync();
  assert.equal(server.log.GET - reads, 2, 'idle checks read just the registry and pointer');
});

test('a previously read remote head that rolls back cannot be silently accepted', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'first'); await a.sync(); await b.sync();
  const path = [...server.files.keys()].find(key => key.includes('/heads/'));
  const previous = server.files.get(path);
  await a.note('x', 'second'); await a.sync(); await b.sync();
  const current = server.files.get(path);
  server.files.set(path, previous);
  const writes = server.log.PUT;
  await assert.rejects(b.sync(), /回退/);
  assert.equal(server.log.PUT, writes);
  assert.equal(await b.getNote('x'), 'second');
  server.files.set(path, current);
  await b.sync();
  assert.equal((await b.conn.status()).phase, 'success');
});

async function setMode(d, pdfs) {
  await d.conn.setSyncOptions((await d.conn.session()).generation, { pdfs });
}

test('no-op checks do not open the full library or publish progress as an edit', async t => {
  const { a, server } = await library(t);
  await a.note('x', 'before'); await a.sync();
  a.store.snapshot = () => assert.fail('should not scan the library');
  a.store.restore = () => assert.fail('should not rewrite the library');
  const { PUT, GET } = server.log;
  for (let i = 0; i < 3; i++) {
    const report = await a.sync();
    assert.equal(report.downloaded + report.uploaded, 0);
    assert.equal((await a.conn.status()).phase, 'success');
  }
  assert.equal(server.log.PUT, PUT);
  assert.equal(server.log.GET - GET, 6, 'just the registry and the pointer');
});

test('a checkpoint bounds cold history replay on a server returning stale listings', async t => {
  const { a, b, server } = await library(t, true);
  for (let i = 0; i < 70; i++) {
    await a.note('x', 'version ' + i);
    await a.sync();
  }
  const changes = [...server.files.keys()].filter(key => key.includes('/changes/'));
  assert.equal(changes.length, 70, 'old clients can still replay the history');
  const mkcol = server.log.MKCOL;
  const report = await b.sync();
  assert.equal(server.log.MKCOL, mkcol, 'joining an existing library should not recreate directories');
  assert(report.downloaded <= 7, 'cold replay requested ' + report.downloaded);
  assert.equal(await b.getNote('x'), 'version 69');
  await b.note('x', 'edited on B'); await b.sync(); await a.sync();
  assert.equal(await a.getNote('x'), 'edited on B');
});

test('failed PUT readback leaves an outbox, a new edit and retry deliver both records', async t => {
  const { a, b, server } = await library(t, true);
  await a.note('x', 'queued');
  const release = intercept(server, (p, o) => {
    if (o.method === 'GET' && p.includes('changes/')) return new Response('bad');
  });
  await assert.rejects(a.sync(), /校验/);
  assert.equal((await a.conn.raw('transfer-sync-v2')).queue.length, 1);
  assert(![...server.files.keys()].some(k => k.includes('heads/')));
  release();
  await a.note('y', 'after interruption');
  await a.sync(); await b.sync();
  assert.equal((await a.conn.raw('transfer-sync-v2')).queue.length, 0);
  assert.equal(await b.getNote('x'), 'queued');
  assert.equal(await b.getNote('y'), 'after interruption');
});

test('a valid delta whose dependency is undiscoverable cannot install a partial library', async t => {
  const { a, b, join, server } = await library(t, true);
  await a.note('x', 'base'); await a.sync(); await b.sync();
  await b.note('x', 'delta'); await b.sync();
  const c = await join();
  const { writer } = await b.conn.raw('transfer-sync-v2');
  const registry = 'paperpane/sync-v2/writers.json', pointer = 'paperpane/sync-v2/heads/' + writer + '.json';
  const original = new Map(server.files);
  const writers = [writer];
  server.files.set(registry, Buffer.from(JSON.stringify({ writers })));
  server.files.set(pointer, Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(original.get(pointer))), writers })));
  await assert.rejects(c.sync(), /未取回/);
  assert.equal((await c.conn.status()).phase, 'failed');
  assert.equal(await c.getNote('x'), undefined);
  for (const [name, bytes] of original) server.files.set(name, bytes);
  await c.sync();
  assert.equal(await c.getNote('x'), 'delta');
});

test('a missing known pointer or change cannot be mistaken for an empty library', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'stable'); await a.sync(); await b.sync();
  const previous = (await b.conn.status()).lastSuccess;
  for (const folder of ['heads', 'changes']) {
    const path = [...server.files.keys()].find(k => k.includes('/' + folder + '/'));
    const bytes = server.files.get(path);
    server.files.delete(path);
    await assert.rejects(b.sync());
    assert.equal((await b.conn.status()).lastSuccess, previous);
    server.files.set(path, bytes);
  }
  await b.sync();
  assert.equal((await b.conn.status()).phase, 'success');
});

test('switching accounts mid-download cannot restore content, publish, or set status on the new account', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'remote'); await a.sync();
  const writes = server.log.PUT;
  const old = (await b.conn.session()).generation;
  const release = intercept(server, async (p, o) => {
    if (o.method === 'GET' && p.includes('/changes/')) {
      release();
      await b.conn.saveDav({ url: server.url, username: 'other', password: 'test' }, false);
    }
  });
  await assert.rejects(b.sync(), /设置已更改/);
  await assert.rejects(b.conn.setSyncOptions(old, { automatic: true }), /设置已更改/);
  assert.equal(await b.getNote('x'), undefined);
  assert.equal(server.log.PUT, writes);
  assert.deepEqual(await b.conn.status(), { phase: 'idle' });
  assert.equal((await b.conn.view()).dav.automatic, false);
});

test('a local edit before apply cancels the entire stale transaction, then merges both sides', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'one'); await a.sync(); await b.sync();
  await a.note('x', 'cloud'); await a.sync();
  const restore = b.store.restore.bind(b.store);
  b.store.restore = async (...args) => {
    b.store.restore = restore;
    await b.note('y', 'local');
    return restore(...args);
  };
  const writes = server.log.PUT;
  const report = await b.sync();
  assert.equal(report.pending, true);
  assert.equal(server.log.PUT, writes);
  assert.equal(await b.getNote('x'), 'one');
  assert.equal(await b.getNote('y'), 'local');
  await b.sync(); await a.sync();
  assert.equal(await b.getNote('x'), 'cloud');
  assert.equal(await a.getNote('y'), 'local');
});

test('429 honors Retry-After without advancing the previous success', async t => {
  const { a, server } = await library(t);
  await a.note('x', 'stable'); await a.sync();
  const previous = await a.conn.status(), before = Date.now();
  intercept(server, () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }));
  await assert.rejects(a.sync(), /频繁/);
  const next = await a.conn.status();
  assert.equal(next.phase, 'failed');
  assert.equal(next.lastSuccess, previous.lastSuccess);
  assert(next.retryAt >= before + 120_000);
});

test('a damaged or half-written unpublished file is repaired from a verified original', async t => {
  const { a, b, server } = await library(t);
  const doc = await pdf(a);
  const path = 'paperpane/assets/' + doc.file.sha256 + '.pdf';
  server.files.set(path, Buffer.from('truncated'));
  await a.sync(); await b.sync();
  assert.equal((await a.conn.status()).phase, 'success');
  assert.equal(Buffer.from(server.files.get(path)).toString(), '%PDF-paper');
  assert.deepEqual(await assets(b), [doc.file.sha256]);
});

for (const status of [401, 403, 507]) test('blocked attachment ' + status + ' needs user action but does not block notes', async t => {
  const { a, b, server } = await library(t);
  await pdf(a);
  let attempts = 0;
  const release = intercept(server, (p, o) => {
    if (p.endsWith('.pdf') && o.method === 'PUT') {
      attempts++;
      return new Response('', { status });
    }
  });
  await a.sync();
  const failure = await a.conn.status();
  assert.equal(failure.phase, 'partial');
  assert.equal(failure.blocked, true);
  assert.equal(failure.retryAt, undefined);
  await a.note('x', 'new');
  await a.sync(); await b.sync();
  assert.equal(await b.getNote('x'), 'new');
  assert.equal(attempts, 1);
  release();
  await a.sync(undefined, { verifyFiles: true }); await b.sync();
  assert.equal((await a.conn.status()).phase, 'success');
  assert.equal((await assets(b)).length, 1);
});

test('manual repair restores a deleted remote PDF from a verified local copy', async t => {
  const { a, b, server } = await library(t);
  const doc = await pdf(a); await a.sync();
  const path = 'paperpane/assets/' + doc.file.sha256 + '.pdf';
  const saved = server.files.get(path);
  server.files.delete(path);
  await b.sync();
  assert.equal((await b.conn.status()).phase, 'partial');
  await a.sync(undefined, { verifyFiles: true });
  assert.deepEqual(server.files.get(path), saved);
  await b.sync();
  assert.equal((await b.conn.status()).phase, 'success');
  assert.deepEqual(await assets(b), [doc.file.sha256]);
});

test('on-demand mode downloads note images but not PDFs, and rejects corrupted content on open', async t => {
  const { a, b, server } = await library(t);
  const doc = await pdf(a);
  const image = Buffer.from('image'), hash = createHash('sha256').update(image).digest('hex');
  await a.store.files.put({ id: 'note-image:' + hash, sha256: hash, blob: new Blob([image]), createdAt: doc.createdAt });
  await a.sync();
  globalThis.indexedDB = a.factory;
  const notes = new NoteDatabase(), annotations = new AnnotationDatabase();
  t.after(async () => { await notes.close(); await annotations.close(); });
  const ref = { documentId: doc.id, fileVersion: doc.fileVersion };
  const content = { format: 'paperpane-markdown', schemaVersion: 1, markdown: '![img](paperpane-asset:' + hash + ')' };
  await notes.writeNote(ref, '', content);
  assert.equal((await a.conn.status()).phase, 'idle');
  await a.sync();
  await annotations.create(ref, { kind: 'highlight', color: 'yellow', comment: '保存旁注',
    selection: { anchor: { ...ref, pages: [{ pageIndex: 0, rects: [{ x: 10, y: 10, width: 20, height: 10 }] }] }, text: 'source' } }, 'mark');
  assert.equal((await a.conn.status()).phase, 'idle');
  await a.sync();
  await setMode(b, 'on-demand'); await b.sync();
  const [cloud] = await b.store.list();
  assert.equal(cloud.file.availability, 'remote');
  const snapshot = await b.store.snapshot();
  assert.equal(snapshot.databases[0].stores.annotations[0].comment, '保存旁注');
  assert.deepEqual(await assets(b), ['note-image:' + hash]);
  globalThis.indexedDB = b.factory;
  const fetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = fetch; });
  globalThis.fetch = () => Promise.resolve(new Response('corrupt'));
  await assert.rejects(readSyncedFile(b.store, cloud), /校验/);
  assert.deepEqual(await assets(b), ['note-image:' + hash]);
  globalThis.fetch = server.fetcher;
  assert.equal(await (await readSyncedFile(b.store, cloud)).text(), '%PDF-paper');
  assert.equal((await b.store.getDocument(cloud.id)).file.availability, 'local');
  await b.sync(); await a.sync();
  assert.equal((await a.conn.status()).phase, 'success');
});

test('the v1 migration keeps a records backup and honors on-demand PDFs', async t => {
  const { a, b, server } = await library(t);
  const doc = await pdf(a);
  const snapshot = canonical(await a.store.snapshot());
  const records = flatten(snapshot);
  const metadata = snapshot.assets.map(({ blob, ...file }) => file);
  const manifest = { format: 'paperpane-sync', version: 3, generation: 'v1', createdAt: doc.createdAt, records, assets: metadata };
  const original = Buffer.from(JSON.stringify(manifest));
  server.files.set('paperpane/manifest.json', original);
  server.files.set('paperpane/assets/' + doc.file.sha256 + '.pdf', Buffer.from('%PDF-paper'));
  let downloads = 0;
  intercept(server, (p, o) => { if (o.method === 'GET' && p.endsWith('.pdf')) downloads++; });
  await setMode(b, 'on-demand');
  const report = await b.sync();
  assert(report.backup && server.files.has(report.backup));
  assert.equal(downloads, 0);
  assert.equal((await b.store.list())[0].file.availability, 'remote');
  assert.deepEqual(server.files.get('paperpane/manifest.json'), original);
  await setMode(b, 'all'); await b.sync();
  assert.equal(downloads, 1);
  assert.deepEqual(await assets(b), [doc.file.sha256]);
});

test('a simultaneous reading position is kept as one visit, with no conflict rows', async t => {
  const { a, b } = await library(t);
  const doc = await pdf(a);
  const pos = (pageIndex, zoom) => ({ pageIndex, offset: pageIndex / 2, zoom, rotation: 0 });
  await a.store.recordReading(doc, pos(0, 1)); await a.sync(); await b.sync();
  const [copy] = await b.store.list();
  await a.store.recordReading(doc, pos(1, 1.5));
  await new Promise(resolve => setTimeout(resolve, 5));
  await b.store.recordReading(copy, pos(0, 2));
  await a.sync(); await b.sync(); await a.sync();
  for (const d of [a, b]) {
    assert.deepEqual((await d.store.list())[0].position, pos(0, 2));
    assert.equal(await d.versions(), 0);
  }
});

test('parallel writers keep unrelated fields and both original texts, even when a third device merges first', async t => {
  const { a, b, join } = await library(t);
  await a.folder('f', { name: 'Draft', color: 'grey' });
  await a.note('paper', 'score is 70%'); await a.sync(); await b.sync();
  await a.folder('f', { name: 'Study' }); await b.folder('f', { color: 'blue' });
  await a.note('paper', 'score is 81%'); await b.note('paper', 'score is 92%');
  await Promise.all([a.sync(), b.sync()]);
  const c = await join(); await c.sync();
  await a.sync(); await b.sync(); await c.sync();
  for (const d of [a, b, c]) {
    const row = await d.getFolder('f');
    assert.equal(row.name, 'Study');
    assert.equal(row.color, 'blue');
    assert.equal(await d.getNote('paper'), await c.getNote('paper'));
    assert.deepEqual(new Set(await d.versionValues()), new Set(['score is 81%', 'score is 92%']));
  }
});

test('cloned profiles retain independent changes through a shared writer pointer', async t => {
  const { a, b, server } = await library(t, true);
  await a.note('one', 'first'); await a.sync();
  const clone = await cloneDevice('clone', server, a);
  t.after(() => Promise.all([clone.store.close(), clone.conn.close()]));
  await a.note('two', 'on A'); await clone.note('three', 'on clone');
  await Promise.all([a.sync(), clone.sync()]);
  await a.sync(); await clone.sync(); await a.sync(); await b.sync();
  for (const d of [a, clone, b]) {
    assert.equal(await d.getNote('two'), 'on A');
    assert.equal(await d.getNote('three'), 'on clone');
  }
});

test('a long background batch yields to fresh edits and keeps the verified files', async t => {
  const { a, b, server } = await library(t, true);
  await a.conn.setSyncOptions((await a.conn.session()).generation, { automatic: true });
  for (const name of ['a', 'b', 'c', 'd', 'e']) await pdf(a, name);
  const uploads = [];
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  intercept(server, async (path, o) => {
    if (!path.endsWith('.pdf') || o.method !== 'PUT') return;
    uploads.push(path);
    if (uploads.length === 1) {
      now += 15_000;
      await a.note('x', 'while syncing');
    }
  });
  const round = await a.sync(undefined, { automatic: true });
  assert.equal(round.pending, true);
  assert.equal(uploads.length, 2, 'finish the active pair, then publish fresh notes before more transfers');
  assert.equal((await a.conn.raw('transfer-sync-files')).ids.length, 2);
  await a.sync(undefined, { automatic: true }); await b.sync();
  assert.equal(await b.getNote('x'), 'while syncing');
  assert.equal((await assets(b)).length, 5);
  assert.equal(uploads.length, 5);
  assert.equal(new Set(uploads).size, 5);
});

test('an interrupted or rate limited file batch resumes without uploading successful files again', async t => {
  const { a, b, server } = await library(t, true);
  for (const name of ['a', 'b', 'c']) await pdf(a, name);
  const counts = new Map();
  let limit = true;
  intercept(server, (path, o) => {
    if (o.method !== 'PUT' || !path.endsWith('.pdf')) return;
    if (counts.size && limit) return new Response('', { status: 429, headers: { 'Retry-After': '60' } });
    counts.set(path, (counts.get(path) ?? 0) + 1);
  });
  const start = Date.now();
  await a.sync();
  const status = await a.conn.status();
  assert.equal(status.phase, 'partial');
  assert.equal(status.failedFiles, 2);
  assert(status.retryAt >= start + 60_000);
  assert.equal((await a.conn.raw('transfer-sync-files')).ids.length, 1);
  limit = false;
  await a.sync(); await b.sync();
  assert.equal(counts.size, 3);
  assert.deepEqual([...counts.values()], [1, 1, 1]);
  assert.equal((await assets(b)).length, 3);
});

test('a deleted record immediately reimported on the same device is not erased by a queued purge', async t => {
  const { a, b } = await library(t);
  await pdf(a); await a.sync(); await b.sync();
  const [row] = (await a.store.snapshot()).databases[0].stores.libraryItems;
  const tx = (await a.store.open()).transaction(['libraryItems', 'meta'], 'readwrite');
  markSyncEdit(tx);
  tx.objectStore('libraryItems').put({ ...row, trashedAt: new Date().toISOString(), inLibrary: false });
  await new Promise(resolve => { tx.oncomplete = resolve; });
  await a.store.purge({ papers: [row.id] });
  await pdf(a); await a.sync(); await b.sync();
  for (const d of [a, b]) {
    assert.equal((await d.store.list()).length, 1);
    assert.equal((await assets(d)).length, 1);
  }
});

test('changing the connection before publication cannot send any old changes', async t => {
  const { a, server } = await library(t);
  await a.note('x', 'old'); await a.sync();
  await a.note('x', 'new');
  const restore = a.store.restore.bind(a.store);
  a.store.restore = async (...args) => {
    const result = await restore(...args);
    await a.conn.disconnect('dav');
    return result;
  };
  const puts = server.log.PUT;
  await assert.rejects(a.sync());
  assert.equal(server.log.PUT, puts);
  assert.equal(await a.conn.dav(), undefined);
  assert.deepEqual(await a.conn.status(), { phase: 'idle' });
  assert.equal(await a.getNote('x'), 'new');
});

for (const interrupted of [false, true]) test('a new target cannot inherit deletions' + (interrupted ? ' after a failed first restore' : ''), async t => {
  const { a, b } = await library(t);
  await pdf(a); await a.sync();
  const [row] = (await a.store.snapshot()).databases[0].stores.libraryItems;
  const tx = (await a.store.open()).transaction(['libraryItems', 'meta'], 'readwrite');
  markSyncEdit(tx);
  tx.objectStore('libraryItems').put({ ...row, trashedAt: new Date().toISOString(), inLibrary: false });
  await new Promise(resolve => { tx.oncomplete = resolve; });
  await a.store.purge({ papers: [row.id] });
  const other = memoryDav();
  const connection = { url: other.url, username: 'other', password: 'fixture' };
  const client = new WebDavClient(connection, other.fetcher);
  await b.conn.saveDav(connection, false);
  await pdf(b); await b.sync(undefined, { client });
  await a.conn.saveDav(connection, false);
  if (interrupted) {
    const restore = a.store.restore.bind(a.store);
    a.store.restore = async () => { throw new Error('interrupted'); };
    await assert.rejects(a.sync(undefined, { client }), /interrupted/);
    a.store.restore = restore;
  }
  await a.sync(undefined, { client }); await b.sync(undefined, { client });
  assert.equal((await b.store.list()).length, 1);
  assert.equal((await a.store.list()).length, 1);
});

test('invalid credentials pause automatic retries and preserve local edits until reconnection', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'draft');
  const release = intercept(server, () => new Response('', { status: 401 }));
  await assert.rejects(a.sync(), /密码/);
  const failure = await a.conn.status();
  assert.equal(failure.blocked, true);
  assert.equal(failure.retryAt, undefined);
  assert.equal(await a.getNote('x'), 'draft');
  release();
  await a.conn.saveDav({ url: server.url, username: 'u', password: 'replacement' }, false);
  assert.equal((await a.conn.status()).blocked, undefined);
  await a.sync(); await b.sync();
  assert.equal(await b.getNote('x'), 'draft');
});

test('new notes can publish during the retry delay of a broken PDF without re-sending the file', async t => {
  const { a, b, server } = await library(t);
  await pdf(a);
  let attempts = 0;
  const release = intercept(server, (p, o) => {
    if (p.endsWith('.pdf') && o.method === 'PUT') {
      attempts++;
      return new Response('', { status: 413 });
    }
  });
  await a.sync();
  const failure = await a.conn.status();
  assert.equal(failure.phase, 'partial');
  await a.note('x', 'urgent');
  assert.equal((await a.conn.status()).pending, true);
  await a.sync();
  assert.equal((await a.conn.status()).retryAt, failure.retryAt);
  assert.equal((await a.conn.status()).pending, false);
  assert.equal(attempts, 1);
  await b.sync();
  assert.equal(await b.getNote('x'), 'urgent');
  release();
  await a.sync(undefined, { verifyFiles: true }); await b.sync();
  assert.equal((await b.conn.status()).phase, 'success');
});

test('a reader can rebuild a missing registry from a verified pointer without uploading local records', async t => {
  const { a, b, server } = await library(t);
  await a.note('x', 'recoverable'); await a.sync();
  const path = 'paperpane/sync-v2/writers.json';
  const old = server.files.get(path);
  server.files.delete(path);
  const report = await b.sync();
  assert.equal(report.uploaded, 0);
  assert.equal(await b.getNote('x'), 'recoverable');
  assert.deepEqual(server.files.get(path), old);
});

test('forged remote metadata cannot remove credentials, and local checkpoints do not appear in the backup', async t => {
  const { a } = await library(t);
  await a.note('x', 'content'); await a.sync();
  const snapshot = await a.store.snapshot();
  const before = await a.conn.dav();
  assert(!snapshot.databases[0].stores.meta.some(row => /^transfer-(sync|secret|connections)/.test(row.key)));
  await assert.rejects(a.store.restore(snapshot, undefined, undefined, undefined, ['paperpane/meta/transfer-secret-dav']), /本机设置/);
  assert.deepEqual(await a.conn.dav(), before);
});
