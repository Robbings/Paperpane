import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { createAcpEngine } from '../tools/acp-bridge/engine.mjs';
import { attachNativeHost, encodeNativeMessage } from '../tools/acp-bridge/native-host.mjs';
import { mapAcpModels, rememberWindow } from '../src/ai/acp/capabilities.ts';
import { requestBudget } from '../src/ai/model-capabilities.ts';
import { endpointUrl } from '../src/ai/model-configuration.ts';
import { turnDeadline } from '../src/ai/acp/transport/deadline.ts';

const user = { role: 'user', text: 'question', images: ['data:image/png;base64,AA=='] };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'pp-agent-'));
  const log = join(dir, 'trace');
  const engine = createAcpEngine({
    command: process.execPath,
    args: [fileURLToPath(new URL('./helpers/acp-agent.mjs', import.meta.url))],
    env: { ACP_TEST_LOG: log },
    cwd: dir,
  });
  t.after(() => {
    engine.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  const calls = (method) =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((v) => JSON.parse(v))
          .filter((v) => v.method === method)
      : [];
  const turn = async (options = {}) => {
    let text = '';
    const result = await engine.runTurn({
      sessionId: 'thread',
      modelId: 'first',
      messages: [user],
      onDelta: (d) => {
        text += d;
      },
      ...options,
    });
    return { text, ...result };
  };
  return { engine, turn, calls };
}

test('unknown and unconfirmed models never dispatch, default must be explicit', async (t) => {
  const { turn, calls } = fixture(t);
  for (const modelId of ['missing', 'unconfirmed', '']) await assert.rejects(turn({ modelId }), /模型/);
  assert.equal(calls('session/prompt').length, 0);
  assert.match((await turn({ modelId: 'second' })).text, /^second\//);
  assert.match((await turn({ modelId: 'default' })).text, /^first\//);
});

test('reusing a conversation requires the same assistant branch and evidence, rebuild restores images', async (t) => {
  const { turn } = fixture(t);
  const a = await turn(),
    b = await turn();
  assert.notEqual(a.text, b.text);
  const messages = [user, { role: 'assistant', text: a.text }, { role: 'user', text: 'continue' }];
  assert.equal((await turn({ messages })).text, 'first/s3/1');
  assert.equal(
    (await turn({ messages: [...messages, { role: 'assistant', text: 'first/s3/1' }, user] })).text,
    'first/s3/1',
  );
  const changed = await turn({ system: 'changed', messages });
  assert.equal(changed.text, 'first/s4/1');
  assert.equal(changed.usage.contextWindow, 128000);
});

test(
  'cancel during initialization never dispatches and simultaneous initialization is exclusive',
  { timeout: 5000 },
  async (t) => {
    const { turn, calls } = fixture(t);
    const ctrl = new AbortController();
    const first = turn({ system: 'delay', signal: ctrl.signal });
    await assert.rejects(turn(), (e) => e.errorCode === 'BUSY');
    while (!calls('session/new').length) await delay(5);
    ctrl.abort();
    await assert.rejects(first, { name: 'AbortError' });
    assert.equal(calls('session/prompt').length, 0);
    assert.equal(calls('session/new').length, 1);
    await turn();
    assert.equal(calls('session/prompt').length, 1);
  },
);

test(
  'parallel stateless batches with the same plan cancel only their own native request',
  { timeout: 5000 },
  async (t) => {
    const { engine, calls } = fixture(t);
    const input = new PassThrough(),
      output = new PassThrough();
    const host = attachNativeHost({ input, output, engine });
    t.after(host.cleanup);
    const replies = [];
    output.on('data', (chunk) => replies.push(JSON.parse(chunk.subarray(4))));
    const post = (msg) => input.write(encodeNativeMessage(msg));
    for (const id of ['a', 'b'])
      post({
        type: 'turn',
        id,
        payload: {
          sessionId: 'plan',
          stateless: true,
          modelId: 'first',
          messages: [{ role: 'user', text: 'wait' }],
        },
      });
    while (replies.filter((r) => r.type === 'delta').length < 2) await delay(5);
    post({ type: 'cancel', id: 'a', sessionId: 'plan' });
    while (!calls('session/close').length) await delay(5);
    assert.deepEqual(
      calls('session/cancel').map((c) => c.params.sessionId),
      [replies.find((r) => r.id === 'a' && r.type === 'delta').text.split('/')[1]],
    );
    post({ type: 'cancel', id: 'b', sessionId: 'plan' });
  },
);

test('unknown capabilities stay unknown, usage supplies local planning estimates, API addresses are preserved', async (t) => {
  const { engine } = fixture(t);
  const rows = mapAcpModels(await engine.discoverModels());
  assert.equal(rows[0].contextWindow, 128000);
  assert.equal(rows[1].contextWindow, undefined);
  assert.equal(rows[0].vision, undefined);
  assert.equal(rows[0].maxOutputTokens, undefined);
  const endpoint = { protocol: 'antigravity-acp', baseUrl: 'native://com.paperpane.agy_acp' };
  const c = { endpoint, model: rows[1], view: { runtime: { maxOutputTokens: 12 } } };
  rememberWindow(endpoint.baseUrl, 'second', 64000);
  assert.equal(requestBudget(c).window, 64000);
  assert.equal(requestBudget(c).requested, undefined);
  assert.equal(endpointUrl('https://example.org/custom/acp'), 'https://example.org/custom/acp');
  assert.throws(() => endpointUrl('native://com.unknown.agent'));
});

test('both transports use the same startup and idle deadlines', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const d = turnDeadline(new AbortController().signal, 10);
  t.mock.timers.tick(29000);
  d.progress();
  t.mock.timers.tick(9000);
  d.progress();
  t.mock.timers.tick(9000);
  assert.equal(d.signal.aborted, false);
  t.mock.timers.tick(1001);
  assert.equal(d.signal.reason.name, 'TimeoutError');
  d.dispose();
  const slow = turnDeadline(new AbortController().signal, 90);
  t.mock.timers.tick(89000);
  assert.equal(slow.signal.aborted, false);
  t.mock.timers.tick(1001);
  assert.equal(slow.signal.reason.name, 'TimeoutError');
  slow.dispose();
});
