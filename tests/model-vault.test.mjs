import test from 'node:test';
import assert from 'node:assert/strict';
import { argon2id } from 'hash-wasm';
import { memoryDav, device, ModelVault, semantic, combine, localConfig, flatten } from './helpers/sync-v2.mjs';

const path = 'paperpane/model-config/config.bin';
const password = 'test passphrase A', other = 'test passphrase B';
const kdf = (password, salt) => argon2id({ password, salt, memorySize: 1024, iterations: 1, parallelism: 1, hashLength: 32, outputType: 'binary' });
const create = { type: 'create', password, trust: true };
const unlock = { type: 'unlock', password, trust: true };
const sync = { type: 'sync' };

function model(host, id = 'service', secret = 'model-secret-' + host) {
  const view = {
    endpoints: [{ id, baseUrl: 'https://' + host + '.invalid/api', name: 'My API', protocol: 'openai-chat', hasKey: true }],
    models: [{ id: 'M' + id, endpointId: id, label: 'Model', modelId: 'model', reasoning: { kind: 'none' } }],
    revision: crypto.randomUUID(), defaultModelId: 'M' + id, features: [], runtime: { timeoutSec: 99 },
    translationApis: [{ id, name: 'Translator', options: {}, kind: 'deepl' }],
    translationEngine: { kind: 'machine', apiId: id }, prompts: [{ id: 'profile', feature: 'explain', name: 'Custom', text: 'custom-prompt-' + host }],
  };
  return { view, keys: { [id]: secret, ['translation-api:' + id]: 'translator-secret-' + host } };
}
async function setup(t) {
  const server = memoryDav();
  async function make(name) {
    const d = await device(name, server);
    const vault = new ModelVault();
    const { generation } = await vault.session();
    const run = (command, signal = new AbortController().signal) => vault.perform({ generation, signal }, command, d.client(), kdf);
    const edit = async input => {
      await vault.write('modelSettings-v1', input);
      await vault.write('transfer-model-edit', crypto.randomUUID());
    };
    const local = () => vault.raw('modelSettings-v1');
    t.after(() => Promise.all([vault.close(), d.store.close(), d.conn.close()]));
    return { ...d, vault, run, edit, local };
  }
  return { server, a: await make('a'), b: await make('b'), c: await make('c') };
}

test('same configuration under different local IDs compares equal; different keys stay paired', () => {
  const a = localConfig(model('one')), b = localConfig(model('one','other'));
  assert.equal(semantic(a), semantic(b));
  assert.equal(combine(a,b).models.length, 1);
  const c = localConfig(model('one','service','second-key'));
  const both = combine(a,c);
  assert.equal(both.endpoints.length, 2);
  assert.equal(both.keys[both.models[1].endpointId], 'second-key');
  assert.equal(both.endpoints[1].name, 'My API（1）');
  assert.equal(both.defaultModelId, a.defaultModelId);
  const differentlyTuned = structuredClone(a);
  differentlyTuned.models[0].contextWindow = 8000;
  const split = combine(a, differentlyTuned);
  assert.equal(split.models.length, 2);
  assert.notEqual(split.models[0].endpointId, split.models[1].endpointId);
  assert.equal(split.models[1].contextWindow, 8000);
});

test('model vault is opt-in and survives a wrong password, independent of library sync', async t => {
  const { server, a, b } = await setup(t);
  await a.edit(model('one')); await b.edit(model('two'));
  await a.run(sync); assert(!server.files.has(path));
  await a.run(create);
  const bytes = server.files.get(path);
  assert.doesNotMatch(Buffer.from(bytes).toString(), /one.invalid|model-secret|translator-secret|custom-prompt|test passphrase/);
  await assert.rejects(b.run({ ...unlock, password: other }), /密码/);
  await assert.rejects(b.run({ ...create, password: other }), /更新/);
  assert.equal((await b.local()).keys.service, 'model-secret-two');
  await a.note('d', 'hello'); await a.sync(); await b.sync();
  assert.equal(await b.getNote('d'), 'hello');
  assert.deepEqual(server.files.get(path), bytes);
  assert.equal((await a.vault.raw('transfer-model-key')).extractable, false);
  await a.vault.disconnect('dav');
  assert.equal(await a.vault.raw('transfer-model-key'), undefined);
  assert.equal((await a.local()).keys.service, 'model-secret-one');
});

test('concurrent first publication selects only one password', async t => {
  const { a, b, c, server } = await setup(t);
  await a.edit(model('one')); await b.edit(model('two'));
  const results = await Promise.allSettled([a.run(create), b.run({ ...create, password: other })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  const winner = results[0].status === 'fulfilled' ? password : other;
  await assert.rejects(c.run({ ...unlock, password: winner === password ? other : password }));
  assert.equal((await c.run({ ...unlock, password: winner })).phase, 'review');
  assert.deepEqual([...server.files.keys()], [path]);
});

test('offline conflicts keep both sets of keys; stale previews cannot replace another update', async t => {
  const { a, b, server } = await setup(t);
  await a.edit(model('one')); await a.run(create);
  await b.edit(model('two'));
  const { preview } = await b.run(unlock);
  assert.doesNotMatch(JSON.stringify(preview), /model-secret|translator-secret|custom-prompt/);
  await a.edit(model('three')); await a.run(sync);
  await assert.rejects(b.run({ type: 'choose', decision: 'local', token: preview.token }), /更新/);
  const review = await b.run({ type: 'review' });
  await b.run({ type: 'choose', decision: 'both', token: review.preview.token });
  const combined = await b.local();
  assert.equal(combined.view.endpoints.length, 2);
  assert.equal(combined.view.translationApis.length, 2);
  assert.equal(combined.view.prompts.length, 2);
  assert.equal(combined.keys['translation-api:' + combined.view.translationApis[1].id], 'translator-secret-three');
  const same = server.files.get(path);
  await b.run(sync);
  assert.deepEqual(server.files.get(path), same);
  assert.equal((await a.run(sync)).phase, 'review');
  const next = await a.run({ type: 'review' });
  await a.run({ type: 'choose', token: next.preview.token, decision: 'remote' });
  assert.deepEqual((await a.local()).keys, combined.keys);
  const edit = await b.local();
  edit.view.models[0].label = 'Renamed';
  await b.edit(edit);
  await b.run(sync);
  await a.run(sync);
  assert.equal((await a.local()).view.models[0].label, 'Renamed');
  assert.equal((await a.local()).view.runtime.timeoutSec, 99);
  await a.edit(model('a')); await b.edit(model('b'));
  await a.run(sync); assert.equal((await b.run(sync)).phase, 'review');
});

test('change retains data, reset removes previous ciphertext; stale clients cannot write back', async t => {
  const { a, b, c, server } = await setup(t);
  await a.edit(model('one')); await a.run(create);
  await b.edit(model('one')); await b.run(unlock);
  const { expected } = await a.run({ type: 'inspect' });
  const change = { type: 'change', expected, password: other, trust: true };
  await assert.rejects(a.run({ ...change, old: 'wrong' }));
  await a.run({ ...change, old: password });
  await assert.rejects(c.run(unlock));
  assert.equal((await c.run({ ...unlock, password: other })).preview.cloud.models, 1);
  await assert.rejects(b.run({ ...change, type: 'reset' }), /更新/);
  const reset = await c.run({ type: 'inspect' });
  await c.run({ ...change, type: 'reset', expected: reset.expected, password: 'reset passphrase' });
  const file = server.files.get(path);
  await b.edit(model('stale'));
  assert.equal((await b.run(sync)).phase, 'locked');
  assert.equal((await a.run(sync)).phase, 'locked');
  assert.equal((await a.local()).keys.service, 'model-secret-one');
  await assert.rejects(a.run({ ...unlock, password: other }));
  assert((await a.run({ ...unlock, password: 'reset passphrase' })).preview.cloud.empty);
  assert.deepEqual(server.files.get(path), file);
  assert.deepEqual([...server.files.keys()], [path]);
});

test('tamper, cancellation, rollback and missing remote all fail closed', async t => {
  const { a, b, server } = await setup(t);
  await a.edit(model('one')); await a.run(create);
  const original = server.files.get(path);
  const envelope = JSON.parse(Buffer.from(original));
  envelope.sequence++;
  server.files.set(path, new TextEncoder().encode(JSON.stringify(envelope)));
  await assert.rejects(b.run(unlock));
  assert.equal((await a.run(sync)).phase, 'retry');
  server.files.set(path, original);
  await a.edit(model('two'));
  const abort = new AbortController(); abort.abort();
  await assert.rejects(a.run(sync, abort.signal));
  assert.deepEqual(server.files.get(path), original);
  await a.run(sync);
  server.files.set(path, original);
  assert.equal((await a.run(sync)).phase, 'retry');
  server.files.delete(path);
  assert.equal((await a.run(sync)).phase, 'retry');
  assert(!server.files.has(path));
});

test('ordinary backup and transfer omit model and template secrets including historical copies', async t => {
  const { a } = await setup(t);
  await a.edit(model('one'));
  const cards = [{ id: 'c', prompt: 'custom-prompt-secret' }];
  await a.conn.write('overview-template-v1', { cards });
  await a.conn.write('ai-v1:test:v1', { cards, overviews: [{ signature: 'https://one.invalid', cards, results: { x: { content: 'saved result' } } }] });
  await a.conn.write('translation:test:v1:run', { profile: { endpointUrl: 'https://one.invalid' } });
  await a.conn.write('transfer-version:test', { store: 'meta', key: 'modelSettings-v1', path: ['keys'], value: 'model-secret-one' });
  const zip = await a.store.snapshot();
  for (const view of [zip, flatten(zip)]) {
    assert.doesNotMatch(JSON.stringify(view), /custom-prompt|model-secret|translator-secret|one.invalid|modelSettings-v1/);
    assert.match(JSON.stringify(view), /saved result/);
  }
  assert.equal((await a.conn.raw('overview-template-v1')).cards[0].prompt, 'custom-prompt-secret');
});

test('any non-empty password encrypts, including one character, whitespace or the WebDAV password', async t => {
  for (const password of ['1', ' ', 'p']) {
    const { a, b, server } = await setup(t);
    await a.edit(model('one'));
    await a.run({ ...create, password });
    assert.doesNotMatch(Buffer.from(server.files.get(path)).toString(), /model-secret|one.invalid/);
    await assert.rejects(b.run({ ...unlock, password: '' }));
    assert.equal((await b.run({ ...unlock, password })).phase, 'review');
  }
});

test('empty password explicitly enables plaintext; switching modes requires consent again', async t => {
  const { a, b, c, server } = await setup(t);
  const text = () => Buffer.from(server.files.get(path)).toString();
  await a.edit(model('one'));
  assert((await a.run({ ...create, password: '' })).plain);
  assert.match(text(), /model-secret-one/);
  assert.equal(await a.vault.raw('transfer-model-key'), undefined);
  const { expected, plain } = await b.run({ type: 'inspect' });
  assert(plain);
  await b.run(sync);
  assert.equal(await b.local(), undefined);
  const review = await b.run({ type: 'acceptPlain', expected });
  await b.run({ type: 'choose', decision: 'remote', token: review.preview.token });
  assert.equal((await b.local()).keys.service, 'model-secret-one');
  await b.edit(model('two'));
  await b.run(sync);
  assert.match(text(), /model-secret-two/);
  await assert.rejects(a.run({ type: 'change', password: 'x', expected, trust: true }));
  await b.run({ type: 'change', password: 'x', expected: (await b.run({ type: 'inspect' })).expected, trust: true });
  assert.doesNotMatch(text(), /model-secret|two.invalid/);
  assert.equal((await a.run(sync)).phase, 'locked');
  await c.edit(model('two'));
  await c.run({ ...unlock, password: 'x' });
  const downgrade = { type: 'change', password: '', expected: (await b.run({ type: 'inspect' })).expected, trust: true };
  await assert.rejects(b.run(downgrade));
  await b.run({ ...downgrade, old: 'x' });
  const original = text();
  await c.edit(model('secret'));
  assert.equal((await c.run(sync)).phase, 'locked');
  assert.equal(text(), original);
  assert.match(original, /model-secret-two/);
  assert.doesNotMatch(JSON.stringify(await b.store.snapshot()), /model-secret|two.invalid/);
});

test('a DAV server ignoring preconditions without MOVE cannot receive the model payload', async t => {
  const { a, server } = await setup(t);
  const fetcher = server.fetcher;
  server.fetcher = (url, options) => options.method === 'MOVE'
    ? new Response('', { status: 405 }) : fetcher(url, options);
  await a.edit(model('one'));
  await assert.rejects(a.run({ ...create, password: '' }), /不支持安全写入/);
  assert.equal(server.files.has(path), false);
  assert.equal((await a.vault.modelStatus()).phase, 'off');
});

test('WebDAV model sync preserves explicit ACP selection and rejects remote bridge addresses', async t => {
  const {a,b}=await setup(t);
  const record = model('local');
  Object.assign(record.view.endpoints[0], { protocol:'antigravity-acp',baseUrl:'native://com.paperpane.agy_acp',hasKey:false });
  record.keys.service='';
  record.view.models[0].modelId='second';
  await a.edit(record);
  await a.run(create);
  const {preview}=await b.run(unlock);
  await b.run({type:'choose', decision:'remote', token:preview.token});
  const remote=await b.local();
  assert.equal(remote.view.endpoints[0].baseUrl,record.view.endpoints[0].baseUrl);
  assert.equal(remote.view.models[0].modelId,'second');
  record.view.endpoints[0].baseUrl='https://remote.invalid';
  assert.throws(()=>localConfig(record),/配置无效/);
});
