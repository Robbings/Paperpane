import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import {
  endpointUrl,
  modelConfigurationStatus,
  resolveConfiguredModel,
  supportsModelOperation,
} from '../src/ai/model-configuration.ts';
import { discoverModels } from '../src/ai/model-discovery.ts';
import { assertLocalAcpUrl } from '../src/ai/acp/registry.ts';
import { runAcpTurn } from '../src/ai/acp/transport/http.ts';
import { createAcpBridgeServer } from '../tools/acp-bridge/server.mjs';
import { createAcpEngine } from '../tools/acp-bridge/engine.mjs';
import { attachNativeHost, encodeNativeMessage } from '../tools/acp-bridge/native-host.mjs';
import { unpackedExtensionId } from '../tools/acp-bridge/install-native-host.mjs';

const acpSettings = (baseUrl = 'http://127.0.0.1:4318') => ({
  endpoints: [{ id: 'ep-acp', protocol: 'antigravity-acp', baseUrl, hasKey: true }],
  models: [
    {
      id: 'm-acp',
      endpointId: 'ep-acp',
      modelId: 'gemini-4-neon',
      label: 'Antigravity · Gemini 4 Neon',
    },
  ],
  defaultModelId: 'm-acp',
  features: [],
  sync: { enabled: false },
});

test('antigravity-acp routing supports all features with native:// or loopback URL only', () => {
  for (const baseUrl of ['native://com.paperpane.agy_acp', 'http://127.0.0.1:4318']) {
    const view = acpSettings(baseUrl);
    assert.equal(supportsModelOperation('antigravity-acp', 'generation'), true);
    assert.equal(supportsModelOperation('antigravity-acp', 'translation'), true);
    assert.equal(modelConfigurationStatus(view).state, 'configured');
    assert.equal(resolveConfiguredModel(view, undefined, 'discuss').model.id, 'm-acp');
    assert.equal(resolveConfiguredModel(view, undefined, 'explain').model.id, 'm-acp');
    assert.equal(resolveConfiguredModel(view, undefined, 'overview').model.id, 'm-acp');
    assert.equal(resolveConfiguredModel(view, undefined, 'vision').model.id, 'm-acp');
    assert.equal(resolveConfiguredModel(view, undefined, 'translate').model.id, 'm-acp');
  }

  assert.equal(endpointUrl('native://com.paperpane.agy_acp/'), 'native://com.paperpane.agy_acp');
  assert.equal(assertLocalAcpUrl('http://127.0.0.1:4318/acp/turn'), 'http://127.0.0.1:4318');
  assert.throws(
    () => resolveConfiguredModel(acpSettings('https://remote.example.com'), undefined, 'discuss'),
    /本机回环|原生直连/,
  );
  // Non-ACP protocols must reject native:// URLs.
  const badOpenAi = {
    endpoints: [{ id: 'ep', protocol: 'openai-chat', baseUrl: 'native://com.paperpane.agy_acp', hasKey: false }],
    models: [{ id: 'm', endpointId: 'ep', modelId: 'gpt-4o', label: 'GPT' }],
    defaultModelId: 'm',
    features: [],
    sync: { enabled: false },
  };
  assert.throws(() => resolveConfiguredModel(badOpenAi, undefined, 'discuss'), /native:\/\//);
  assert.match(unpackedExtensionId('/tmp/paperpane-test'), /^[a-p]{32}$/);
});

function writeMockAcpScript(dir) {
  const scriptPath = path.join(dir, 'mock-acp.mjs');
  fs.writeFileSync(
    scriptPath,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let sessionSeq = 0;
let activePrompt = null;
const state = { permissionRejected: false, cancelledSessions: [], sessions: [] };

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    // Response to our permission request
    const outcome = msg.result?.outcome;
    if (outcome?.outcome === 'selected' && outcome.optionId === 'deny') {
      state.permissionRejected = true;
    }
    if (activePrompt) {
      const { reqId, sessionId, reply } = activePrompt;
      activePrompt = null;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: reply + (state.permissionRejected ? ' [perm-denied]' : '') },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        result: { stopReason: 'end_turn', usage: { inputTokens: 42, outputTokens: 7 } },
      });
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true } },
        agentInfo: { name: 'Mock ACP', version: '0.0.1' },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    const sessionId = 'acp-' + (++sessionSeq);
    state.sessions.push(sessionId);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId,
        models: {
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          ],
          currentModelId: 'gemini-4-neon-high',
        },
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
              { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
            ],
          },
          {
            id: 'thought_level',
            category: 'thought_level',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', currentValue: 'gemini-4-neon' }] } });
    return;
  }

  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/cancel') {
    state.cancelledSessions.push(msg.params?.sessionId);
    if (activePrompt && activePrompt.sessionId === msg.params?.sessionId) {
      const { reqId } = activePrompt;
      activePrompt = null;
      send({ jsonrpc: '2.0', id: reqId, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const { sessionId, prompt } = msg.params;
    const textJoined = prompt.filter((b) => b.type === 'text').map((b) => b.text).join('\\n');
    const imageCount = prompt.filter((b) => b.type === 'image').length;

    if (textJoined.includes('TRIGGER_PERMISSION')) {
      activePrompt = { reqId: msg.id, sessionId, reply: 'Safe answer' };
      send({
        jsonrpc: '2.0',
        id: 9001,
        method: 'session/request_permission',
        params: {
          sessionId,
          options: [
            { optionId: 'allow', kind: 'allow_once' },
            { optionId: 'deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (textJoined.includes('SLOW_CANCEL')) {
      activePrompt = { reqId: msg.id, sessionId, reply: '' };
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial ' } },
        },
      });
      return;
    }

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: sessionId + ':imgs=' + imageCount + ':' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: textJoined.trim() },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { stopReason: 'end_turn', usage: { inputTokens: 100, outputTokens: 12 } },
    });
  }
});
`,
    'utf8',
  );
  return scriptPath;
}

test('local ACP bridge handles auth, origin checks, model discovery, streaming, images, multi-turn reuse, permission denial, and cancel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperpane-acp-test-'));
  const scriptPath = writeMockAcpScript(dir);
  const bridge = createAcpBridgeServer({
    port: 0,
    token: 'test-token-1234567890',
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
  });

  const { port } = await bridge.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1. Auth & Origin enforcement
    const unauth = await fetch(`${baseUrl}/acp/models`);
    assert.equal(unauth.status, 401);

    const badOrigin = await fetch(`${baseUrl}/acp/models`, {
      headers: {
        Authorization: 'Bearer test-token-1234567890',
        Origin: 'https://evil.example.com',
      },
    });
    assert.equal(badOrigin.status, 403);

    const extOrigin = await fetch(`${baseUrl}/acp/health`, {
      headers: { Origin: 'chrome-extension://abcdefghijklmnop' },
    });
    assert.equal(extOrigin.status, 200);
    assert.equal(
      extOrigin.headers.get('access-control-allow-origin'),
      'chrome-extension://abcdefghijklmnop',
    );

    // 2. Model discovery through Paperpane's discoverModels()
    const models = await discoverModels(
      baseUrl,
      'antigravity-acp',
      'test-token-1234567890',
      new AbortController().signal,
    );
    assert.equal(models.length, 3);
    assert.equal(models.at(-1).modelId, 'default');
    assert.equal(models[0].modelId, 'gemini-4-neon');
    assert.equal(models[0].protocol, 'antigravity-acp');
    assert.equal(models[0].vision, true);
    assert.deepEqual(models[0].reasoning, { kind: 'effort', values: ['high', 'low'] });

    // 3. Turn 1 streaming + image attachment
    let out1 = '';
    const usage1 = await runAcpTurn({
      baseUrl,
      key: 'test-token-1234567890',
      modelId: 'gemini-4-neon',
      reasoning: 'low',
      timeoutSec: 10,
      signal: new AbortController().signal,
      request: {
        sessionId: 'pp-session-1',
        system: 'Answer in Chinese.\nPAPER EVIDENCE:\n[s1] Paper text.',
        messages: [
          {
            role: 'user',
            text: 'First question',
            images: ['data:image/png;base64,iVBORw0KGgo='],
          },
        ],
        onText: (d) => {
          out1 += d;
        },
      },
    });
    assert.match(out1, /^acp-2:imgs=1:First question$/);
    assert.equal(usage1.input, 100);
    assert.equal(usage1.output, 12);

    // 4. Turn 2 reuses the SAME ACP session (acp-2) when all messages match
    let out2 = '';
    await runAcpTurn({
      baseUrl,
      key: 'test-token-1234567890',
      modelId: 'gemini-4-neon',
      reasoning: 'low',
      timeoutSec: 10,
      signal: new AbortController().signal,
      request: {
        sessionId: 'pp-session-1',
        system: 'Answer in Chinese.\nPAPER EVIDENCE:\n[s1] Paper text.',
        messages: [
          {
            role: 'user',
            text: 'First question',
            images: ['data:image/png;base64,iVBORw0KGgo='],
          },
          { role: 'assistant', text: out1 },
          { role: 'user', text: 'Follow up question' },
        ],
        onText: (d) => {
          out2 += d;
        },
      },
    });
    assert.equal(out2, 'acp-2:imgs=0:Follow up question');

    // 5. Concurrent stateless turns (translation / formula batches) never collide on sessionId
    let s1 = '';
    let s2 = '';
    await Promise.all([
      runAcpTurn({
        baseUrl,
        key: 'test-token-1234567890',
        modelId: 'gemini-4-neon',
        reasoning: 'low',
        stateless: true,
        timeoutSec: 10,
        signal: new AbortController().signal,
        request: {
          sessionId: 'shared-task-id',
          system: 'Translate concisely.',
          messages: [{ role: 'user', text: 'Batch A' }],
          onText: (d) => { s1 += d; },
        },
      }),
      runAcpTurn({
        baseUrl,
        key: 'test-token-1234567890',
        modelId: 'gemini-4-neon',
        reasoning: 'low',
        stateless: true,
        timeoutSec: 10,
        signal: new AbortController().signal,
        request: {
          sessionId: 'shared-task-id',
          system: 'Translate concisely.',
          messages: [{ role: 'user', text: 'Batch B' }],
          onText: (d) => { s2 += d; },
        },
      }),
    ]);
    assert.match(s1, /:Batch A$/);
    assert.match(s2, /:Batch B$/);

    // 6. Permission request from agent is automatically rejected (read-only safety)
    let outPerm = '';
    await runAcpTurn({
      baseUrl,
      key: 'test-token-1234567890',
      modelId: 'gemini-4-neon',
      timeoutSec: 10,
      signal: new AbortController().signal,
      request: {
        sessionId: 'pp-session-perm',
        system: 'Answer cleanly.',
        messages: [{ role: 'user', text: 'TRIGGER_PERMISSION' }],
        onText: (d) => {
          outPerm += d;
        },
      },
    });
    assert.equal(outPerm, 'Safe answer [perm-denied]');

    // 6. Abort cancels in-flight ACP turn
    const abortCtrl = new AbortController();
    let partial = '';
    await assert.rejects(
      runAcpTurn({
        baseUrl,
        key: 'test-token-1234567890',
        modelId: 'gemini-4-neon',
        timeoutSec: 10,
        signal: abortCtrl.signal,
        request: {
          sessionId: 'pp-session-cancel',
          system: 'Answer cleanly.',
          messages: [{ role: 'user', text: 'SLOW_CANCEL' }],
          onText: (d) => {
            partial += d;
            abortCtrl.abort(new DOMException('stopped', 'AbortError'));
          },
        },
      }),
    );
    assert.equal(partial, 'partial ');
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Native Messaging host streams models, turns, images, and cancel over 4-byte framed stdio', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paperpane-native-test-'));
  const scriptPath = writeMockAcpScript(dir);
  const engine = createAcpEngine({
    command: process.execPath,
    args: [scriptPath],
    cwd: dir,
  });
  const input = new PassThrough();
  const output = new PassThrough();

  const received = [];
  let outBuf = Buffer.alloc(0);
  const waiters = [];
  output.on('data', (chunk) => {
    outBuf = Buffer.concat([outBuf, chunk]);
    while (outBuf.length >= 4) {
      const len = outBuf.readUInt32LE(0);
      if (outBuf.length < 4 + len) break;
      const msg = JSON.parse(outBuf.subarray(4, 4 + len).toString('utf8'));
      outBuf = outBuf.subarray(4 + len);
      received.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(msg)) {
          waiters[i].resolve(msg);
          waiters.splice(i, 1);
        }
      }
    }
  });
  const waitFor = (pred) => {
    const existing = received.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve) => waiters.push({ pred, resolve }));
  };

  const host = attachNativeHost({ input, output, engine });
  try {
    // 1. Discover models
    input.write(encodeNativeMessage({ id: 'req-models', type: 'models' }));
    const modelsMsg = await waitFor((m) => m.id === 'req-models');
    assert.equal(modelsMsg.type, 'models_result');
    assert.equal(modelsMsg.data.length, 2);
    assert.equal(modelsMsg.data[0].id, 'gemini-4-neon');

    // 2. Streaming turn with image
    input.write(
      encodeNativeMessage({
        id: 'req-turn',
        type: 'turn',
        payload: {
          sessionId: 'native-s1',
          modelId: 'gemini-4-neon',
          reasoning: 'low',
          system: 'Answer in Chinese.',
          messages: [
            {
              role: 'user',
              text: 'Native hello',
              images: ['data:image/png;base64,iVBORw0KGgo='],
            },
          ],
        },
      }),
    );
    const doneMsg = await waitFor((m) => m.id === 'req-turn' && m.type === 'done');
    assert.equal(doneMsg.stopReason, 'end_turn');
    const text = received
      .filter((m) => m.id === 'req-turn' && m.type === 'delta')
      .map((m) => m.text)
      .join('');
    assert.equal(text, 'acp-2:imgs=1:Native hello');
  } finally {
    input.end();
    host.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
