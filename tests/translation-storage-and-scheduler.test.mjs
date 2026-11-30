import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import 'fake-indexeddb/auto';

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { TranslationSession } from './src/translation/session';
      export { TranslationStore } from './src/data/translation-store';
      export { ImportTranslationJobs } from './src/translation/import-jobs';
      export { TranslationError } from './src/translation/errors';
      export { runTranslationQueue } from './src/translation/queue';
      export { resolveProviderSchedule } from './src/translation/scheduler-policy';
      export { modelSlot, coolModel, recordModelTokens } from './src/ai/limit';
    `,
    resolveDir: process.cwd(),
  },
  alias: { '@': resolve('src') },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  plugins: [
    {
      name: 'session-test-boundary',
      setup(b) {
        b.onLoad({ filter: /\/model-settings\.ts$/ }, () => ({
          contents: `
            export class ModelSettingsStore {
              async close() {}
              async resolveTranslationEngine() {
                return {
                  kind: 'llm',
                  key: 'llm:test-model',
                  label: 'Test Model',
                  revision: 'cfg-1',
                  connection: {
                    view: { runtime: { concurrency: 2, timeoutSec: 30, maxOutputTokens: null, translation: globalThis.__testRuntimeTranslation } },
                    model: { id: 'test-model', modelId: 'deepseek-v4-flash', reasoning: { kind: 'none' } },
                    endpoint: { id: 'ep', baseUrl: 'https://api.deepseek.com/v1', protocol: 'openai-chat' },
                    key: 'k',
                  },
                };
              }
            }
          `,
        }));
        b.onLoad({ filter: /\/consent\.ts$/ }, () => ({
          contents: 'export async function allowTranslation(){ return true; }',
        }));
        b.onLoad({ filter: /\/task-engine\.ts$/ }, () => ({
          contents: `
            export function carryOutputs(run) { return structuredClone(run.outputs); }
            export function createBatchContext() { return () => globalThis.__cacheContext ?? ''; }
            export function packBatches(sentences) { return globalThis.__packFn ? globalThis.__packFn(sentences) : [sentences]; }
            export function prepareTranslation(_resolved, language, sourceLanguage) {
              return {
                profile: {
                  engine: { kind: 'llm', key: 'llm:test-model' },
                  modelId: 'test-model',
                  modelName: 'deepseek-v4-flash',
                  endpointId: 'ep',
                  endpointUrl: 'https://api.deepseek.com/v1',
                  protocol: 'openai-chat',
                  configRevision: 'cfg-1',
                  language,
                  sourceLanguage,
                  promptVersion: 'test-v4',
                },
                concurrency: 2,
                initialConcurrency: 2,
                rpm: 6000,
                minInterval: 1,
                initialInterval: 1,
                maxContextCharacters: 4000,
                cacheProfile: globalThis.__cacheProfile,
                engine: {
                  id: 'llm',
                  async translate(input, onOutput) {
                    return globalThis.__translateImpl(input, onOutput);
                  }
                }
              };
            }
          `,
        }));
      },
    },
  ],
});

const {
  TranslationSession,
  TranslationStore,
  ImportTranslationJobs,
  TranslationError,
  runTranslationQueue,
  resolveProviderSchedule,
  modelSlot,
} = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);

// Realistic in-memory Web Locks implementation for concurrency & conflict testing
const heldLocks = new Set();
Object.defineProperty(globalThis.navigator, 'locks', {
  configurable: true,
  value: {
    async request(name, optsOrCb, maybeCb) {
      const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
      const opts = typeof optsOrCb === 'function' ? {} : optsOrCb;
      if (opts.ifAvailable && heldLocks.has(name)) return cb(null);
      while (heldLocks.has(name)) {
        opts.signal?.throwIfAborted();
        await new Promise((r) => setTimeout(r, 10));
      }
      heldLocks.add(name);
      try {
        return await cb({ name });
      } finally {
        heldLocks.delete(name);
      }
    },
    async query() {
      return { held: [...heldLocks].map((name) => ({ name })) };
    },
  },
});

// Simple localStorage polyfill for cross-tab limit tests in Node
const memStorage = new Map();
globalThis.localStorage = {
  getItem: (k) => (memStorage.has(k) ? memStorage.get(k) : null),
  setItem: (k, v) => memStorage.set(k, String(v)),
  removeItem: (k) => memStorage.delete(k),
  clear: () => memStorage.clear(),
};

async function seedDocument(store, ref) {
  const native = await store.open();
  const tx = native.transaction('documents', 'readwrite');
  tx.objectStore('documents').put({
    id: ref.documentId,
    documentId: ref.documentId,
    fileVersion: ref.fileVersion,
    syncScope: 'record-and-file',
  });
  await new Promise((ok, no) => {
    tx.oncomplete = ok;
    tx.onabort = () => no(tx.error);
  });
}

const makePaper = (ref, count = 6) => ({
  ...ref,
  version: 'layout-sentences-2',
  pageCount: 1,
  warnings: [],
  sentences: Array.from({ length: count }, (_, i) => ({
    id: `s${i}`,
    paragraphId: 'p0',
    source: `Source sentence number ${i}.`,
    kind: 'text',
    anchor: { ...ref, pages: [{ pageIndex: 0, rects: [{ x: 10, y: 20 + i * 14, width: 180, height: 12 }] }] },
    approximate: false,
    warnings: [],
  })),
});

test('malformed batches reach single-sentence retries and only failed sentences are resent on resume', async () => {
  const store = new TranslationStore();
  const ref = { documentId: 'malformed-batch-doc', fileVersion: 'v1' };
  await seedDocument(store, ref);
  const paper = makePaper(ref, 13);
  const session = new TranslationSession(ref, async () => paper, () => {});
  const calls = [];
  let rejectLast = true;
  globalThis.__translateImpl = async ({ sentences, retryRound }, onOutput) => {
    const ids = sentences.map((s) => s.id);
    calls.push(ids);
    if (ids.length > 1) {
      if (ids.includes('s0')) {
        await onOutput({ raw: '', sentences: [{ id: 's0', text: '已收到的译文', complete: true }] });
      }
      throw new TranslationError('invalid NDJSON', true, false, 0, 'content');
    }
    const id = ids[0];
    if (rejectLast) assert.ok(retryRound >= 1, 'the retry can use the plain-text prompt');
    if (id === 's12' && rejectLast) throw new TranslationError('no translation', true, false, 0, 'content');
    await onOutput({ raw: '', sentences: [{ id, text: '译文 ' + id, complete: true }] });
  };
  try {
    await session.load();
    await session.start('zh-CN');
    assert.deepEqual(calls.filter(ids => ids.length > 1).map(ids => ids.length), [13, 6, 6, 3, 3, 3, 3]);
    assert.deepEqual(new Set(calls.slice(1).flat()), new Set(paper.sentences.slice(1).map(s => s.id)));
    assert.equal(calls.filter(ids => ids.length === 1 && ids[0] === 's12').length, 3);
    assert.equal(session.run.phase, 'failed');
    assert.equal(session.output('s0').text, '已收到的译文');
    assert.equal(session.output('s12').state, 'failed');
    assert.equal(Object.values(session.run.outputs).filter(out => out.state === 'done').length, 12);

    // The previous build persisted source-only failures as completed.
    const saved = await store.latest(ref);
    await store.saveRun({
      ...saved,
      revision: 'legacy',
      phase: 'completed',
      error: undefined,
      outputs: { ...saved.outputs, s12: { state: 'original', text: '', error: 'no translation' } },
    }, saved.revision);
    const restored = await store.latest(ref);
    assert.equal(restored.phase, 'failed');
    assert.equal(restored.outputs.s12.state, 'failed');

    calls.length = 0;
    rejectLast = false;
    await session.resume('zh-CN');
    assert.deepEqual(calls, [['s12']]);
    assert.equal(session.run.sessionId, saved.sessionId);
    assert.equal(session.run.phase, 'completed');
  } finally {
    await session.dispose();
    await store.close();
  }
});

test('formula drafts are held during retries, replaced on success and kept on failure', async () => {
  const store = new TranslationStore();
  const ref = { documentId: 'formula-drafts-doc', fileVersion: 'v1' };
  await seedDocument(store, ref);
  const session = new TranslationSession(ref, async () => makePaper(ref, 2), () => {});
  const preview = '正文先显示 〔公式或链接待核对〕';
  globalThis.__translateImpl = async ({ sentences, retryRound }, onOutput) => {
    if (!retryRound) {
      await onOutput({
        raw: '',
        sentences: sentences.map(({ id }) => ({ id, text: preview, complete: false })),
      });
      assert.equal(session.output('s0').text, preview);
    } else {
      const id = sentences[0].id;
      await onOutput({ raw: '', sentences: [{ id, text: '较短的重试输出', complete: false }] });
      assert.equal(session.output(id).text, preview);
      if (id === 's1') {
        await onOutput({ raw: '', sentences: [{ id, text: '正文与 $x = 1$ 已恢复', complete: true }] });
        return;
      }
    }
    throw new TranslationError('missing placeholder', true, false, 0, 'content');
  };
  try {
    await session.load();
    await session.start('zh-CN');
    const saved = await store.latest(ref);
    assert.equal(saved.phase, 'failed');
    assert.equal(saved.outputs.s0.state, 'failed');
    assert.equal(saved.outputs.s0.text, preview);
    assert.equal(saved.outputs.s1.state, 'done');
    assert.equal(saved.outputs.s1.text, '正文与 $x = 1$ 已恢复');
  } finally {
    await session.dispose();
    await store.close();
  }
});

test('validated LLM batches can be reused across documents but a new context or explicit retranslation uses the model', async () => {
  const store = new TranslationStore();
  const sessions = [];
  let calls = 0;
  globalThis.__cacheProfile = 'test-model-cache-config';
  globalThis.__cacheContext = 'Shared terminology.';
  globalThis.__translateImpl = async ({ sentences }, onOutput) => {
    calls++;
    await onOutput({
      raw: '',
      sentences: sentences.map(({ id }) => ({ id, text: '译文批次 ' + calls, complete: true })),
    });
  };
  const open = async (id) => {
    const ref = { documentId: id, fileVersion: 'v1' };
    await seedDocument(store, ref);
    const paper = makePaper(ref, 2);
    paper.sentences.forEach(s => { s.id = id + '-' + s.id; });
    const session = new TranslationSession(ref, async () => paper, () => {});
    sessions.push(session);
    await session.load();
    await session.start('zh-CN');
    assert.equal(session.run.phase, 'completed');
    return session;
  };
  try {
    await open('cache-first');
    const copy = await open('cache-copy');
    assert.equal(calls, 1, 'the other document did not use the model');
    assert.equal(copy.output('cache-copy-s1').text, '译文批次 1');
    assert.equal((await store.latest(copy.ref)).outputs['cache-copy-s0'].state, 'done');

    globalThis.__cacheContext = 'Different terminology.';
    await open('cache-different-context');
    assert.equal(calls, 2);

    globalThis.__cacheContext = 'Shared terminology.';
    await copy.start('zh-CN', undefined, false, undefined, true);
    assert.equal(calls, 3);
    assert.equal(copy.output('cache-copy-s0').text, '译文批次 3');
    const refreshed = await open('cache-third');
    assert.equal(calls, 3);
    assert.equal(refreshed.output('cache-third-s0').text, '译文批次 3');

    globalThis.__cacheProfile = 'alternate-model';
    await open('cache-different-model');
    assert.equal(calls, 4);
    await store.clearCache();
    await open('cache-cleared');
    assert.equal(calls, 5);
  } finally {
    delete globalThis.__cacheProfile;
    delete globalThis.__cacheContext;
    await Promise.all(sessions.map(s => s.dispose()));
    await store.close();
  }
});

test('streaming 180 token deltas avoids per-delta full saveRun writes, coalesces UI updates, and writes minimal changes log entries', async () => {
  const store = new TranslationStore();
  const ref = { documentId: 'stream-perf-doc', fileVersion: 'v1' };
  await seedDocument(store, ref);
  const paper = makePaper(ref, 6);

  let saveRunCalls = 0;
  let saveDeltaCalls = 0;
  const origSaveRun = TranslationStore.prototype.saveRun;
  const origSaveDelta = TranslationStore.prototype.saveDelta;
  TranslationStore.prototype.saveRun = async function (...args) {
    saveRunCalls++;
    return origSaveRun.apply(this, args);
  };
  TranslationStore.prototype.saveDelta = async function (...args) {
    saveDeltaCalls++;
    return origSaveDelta.apply(this, args);
  };

  let uiRenders = 0;
  globalThis.__packFn = (sentences) => [sentences.slice(0, 3), sentences.slice(3)];
  globalThis.__translateImpl = async (input, onOutput) => {
    for (const s of input.sentences) {
      const fullText = `这是第 ${s.id} 句的完整流式译文内容。`;
      // Emit 30 small streaming deltas per sentence (6 sentences * 30 = 180 deltas!)
      for (let i = 1; i < fullText.length; i++) {
        await onOutput({
          raw: fullText[i - 1],
          sentences: [{ id: s.id, text: fullText.slice(0, i), complete: false }],
        });
      }
      await onOutput({
        raw: fullText.at(-1) + '\n',
        sentences: [{ id: s.id, text: fullText, complete: true }],
      });
    }
  };

  try {
    const s = new TranslationSession(ref, async () => paper, () => uiRenders++);
    await s.load();
    uiRenders = 0;
    await s.start('zh-CN');

    assert.equal(s.run.phase, 'completed');
    for (let i = 0; i < 6; i++) {
      assert.equal(s.output(`s${i}`).state, 'done');
      assert.match(s.output(`s${i}`).text, /完整流式译文/);
    }
    // Previously 180 deltas caused ~186 full saveRun calls! Now only start + 2 batch checkpoints + completion = 4!
    assert.ok(saveRunCalls <= 5, `expected <=5 full saveRun snapshots, got ${saveRunCalls}`);
    assert.ok(uiRenders < 40, `expected coalesced UI renders (<40 for 180 deltas), got ${uiRenders}`);

    // Check IndexedDB changes journal bloat: only start + final completion recorded in changes!
    const native = await store.open();
    const changes = await new Promise((ok) => {
      const r = native.transaction('changes', 'readonly').objectStore('changes').getAll();
      r.onsuccess = () => ok(r.result.filter((c) => c.entity === 'translation' && c.documentId === ref.documentId));
    });
    assert.ok(changes.length <= 3, `changes journal should have <=3 rows instead of 180+, got ${changes.length}`);

    // Verify WAL was cleaned up upon final snapshot
    const walRows = await new Promise((ok) => {
      const r = native.transaction('meta', 'readonly').objectStore('meta').getAllKeys();
      r.onsuccess = () => ok(r.result.filter((k) => String(k).startsWith(`translation-wal:${ref.documentId}:`)));
    });
    assert.equal(walRows.length, 0, 'WAL record is atomically removed when full snapshot commits');
    assert.equal(s.hasUnsavedChanges, false);
    await s.dispose();
  } finally {
    TranslationStore.prototype.saveRun = origSaveRun;
    TranslationStore.prototype.saveDelta = origSaveDelta;
    globalThis.__packFn = undefined;
    await store.close();
  }
});

test('WAL crash recovery in latest() restores completed sentences written before an abrupt crash', async () => {
  const store = new TranslationStore();
  const ref = { documentId: 'wal-crash-doc', fileVersion: 'v1' };
  await seedDocument(store, ref);

  const baseRun = {
    ...ref,
    id: 'run-wal-1',
    sessionId: 'sess-wal-1',
    revision: 'rev-base',
    extractionVersion: 'layout-sentences-2',
    createdAt: '2026-11-17T08:00:00.000Z',
    updatedAt: '2026-11-17T08:00:00.000Z',
    scope: { kind: 'document' },
    profile: {
      engine: { kind: 'llm', key: 'llm:test-model' },
      modelId: 'test-model',
      modelName: 'deepseek-v4-flash',
      endpointId: 'ep',
      endpointUrl: 'https://api.deepseek.com/v1',
      protocol: 'openai-chat',
      configRevision: 'cfg-1',
      language: 'zh-CN',
      promptVersion: 'test-v4',
    },
    phase: 'running',
    requested: ['s0', 's1', 's2'],
    outputs: {
      s0: { text: '', state: 'pending' },
      s1: { text: '', state: 'pending' },
      s2: { text: '', state: 'pending' },
    },
    attempts: [],
  };
  await store.saveRun(baseRun, undefined);
  await store.saveDelta(ref, baseRun.id, 'rev-base', {
    updatedAt: '2026-11-17T08:00:05.000Z',
    outputs: {
      s0: { engine: 'llm:test-model', text: '崩溃前已完成的句子零', state: 'done', format: 'markdown-math-v1' },
      s1: { engine: 'llm:test-model', text: '半句', state: 'streaming', format: 'markdown-math-v1' },
    },
  });

  // Reopen a fresh session after simulated browser crash (lock not held):
  const translatedIds = [];
  globalThis.__translateImpl = async (input, onOutput) => {
    for (const s of input.sentences) {
      translatedIds.push(s.id);
      await onOutput({ raw: 'ok\n', sentences: [{ id: s.id, text: '恢复译文:' + s.id, complete: true }] });
    }
  };

  const session = new TranslationSession(ref, async () => makePaper(ref, 3), () => {});
  await session.load();
  assert.equal(session.run.phase, 'interrupted');
  assert.equal(session.output('s0').state, 'done');
  assert.equal(session.output('s0').text, '崩溃前已完成的句子零');
  assert.equal(session.output('s1').state, 'partial', 'streaming WAL entry becomes partial on crash recovery');

  // Resuming translates ONLY s1 and s2, keeping s0 untouched!
  await session.resume('zh-CN');
  assert.deepEqual(translatedIds, ['s1', 's2']);
  assert.equal(session.output('s0').text, '崩溃前已完成的句子零');
  assert.equal(session.output('s2').text, '恢复译文:s2');
  assert.equal(session.run.phase, 'completed');

  // Also verify revision conflict check on saveDelta:
  await assert.rejects(
    () =>
      store.saveDelta(ref, baseRun.id, 'stale-revision', {
        updatedAt: new Date().toISOString(),
        outputs: { s0: { text: 'bad', state: 'done' } },
      }),
    /其他窗口更新/,
  );

  await session.dispose();
  await store.close();
});

test('storage failure blocks document leave and recovers cleanly on retrySave()', async () => {
  const store = new TranslationStore();
  const ref = { documentId: 'save-fail-doc', fileVersion: 'v1' };
  await seedDocument(store, ref);

  let failNextSave = false;
  const origSaveRun = TranslationStore.prototype.saveRun;
  TranslationStore.prototype.saveRun = async function (...args) {
    if (failNextSave) throw new Error('QuotaExceededError');
    return origSaveRun.apply(this, args);
  };

  globalThis.__translateImpl = async (input, onOutput) => {
    failNextSave = true;
    await onOutput({
      raw: 'ok\n',
      sentences: input.sentences.map((s) => ({ id: s.id, text: '译文:' + s.id, complete: true })),
    });
  };

  try {
    const session = new TranslationSession(ref, async () => makePaper(ref, 2), () => {});
    await session.load();
    await session.start('zh-CN');

    assert.equal(session.saveFailed, true);
    assert.equal(session.hasUnsavedChanges, true);
    assert.equal(await session.prepareToLeave(), false, 'must refuse leaving paper when saveFailed is true');
    session.cancelLeave();

    // Free up storage and call retrySave():
    failNextSave = false;
    await session.retrySave();
    assert.equal(session.saveFailed, false);
    assert.equal(await session.prepareToLeave(), true);
    await session.dispose();
  } finally {
    TranslationStore.prototype.saveRun = origSaveRun;
    await store.close();
  }
});

test('adaptive scheduler respects Retry-After on 429, halves concurrency, ramps back up via AIMD, and isolates content/5xx errors', async () => {
  // 1. Provider policy checks:
  const baseConn = (presetId, modelId, runtime = { timeoutSec: 60, concurrency: 4, maxOutputTokens: null }) => ({
    endpoint: { id: 'e', presetId, protocol: 'openai-chat', baseUrl: 'https://api.example/v1' },
    model: { id: 'm', modelId },
    view: { runtime },
  });
  const dsPolicy = resolveProviderSchedule(baseConn('deepseek', 'deepseek-v4-flash'));
  assert.equal(dsPolicy.concurrency, 4);
  assert.equal(dsPolicy.initialInterval, 2000);
  assert.equal(dsPolicy.minInterval, 1000);
  const savedRate = (requestsPerMinute, rateMode) => resolveProviderSchedule(baseConn('deepseek', 'deepseek-v4-flash', {
    timeoutSec: 60,
    concurrency: 3,
    maxOutputTokens: null,
    translation: { batchSentences: 24, batchCharacters: 6000, requestsPerMinute, rateMode, protectFormulas: false },
  }));
  assert.equal(savedRate(30).minInterval, 1000, 'a previous default saved alongside a toggle stays automatic');
  assert.equal(savedRate(30, 'manual').minInterval, 2000, 'explicit 30 RPM is honored');
  assert.equal(savedRate(12).minInterval, 5000, 'legacy non-default caps are preserved');
  assert.equal(savedRate(12, 'auto').minInterval, 1000, 'automatic mode ignores the remembered manual value');

  const groqPolicy = resolveProviderSchedule(baseConn('groq', 'qwen/qwen3.8-27b'));
  assert.equal(groqPolicy.initialConcurrency, 1);
  assert.equal(groqPolicy.concurrency, 2);
  assert.equal(groqPolicy.tpmLimit, 12000);

  const freePolicy = resolveProviderSchedule(baseConn('openrouter', 'deepseek/deepseek-r1:free'));
  assert.equal(freePolicy.initialConcurrency, 1);
  assert.equal(freePolicy.initialInterval, 6000);

  const userCapped = resolveProviderSchedule(
    baseConn('deepseek', 'deepseek-v4-flash', {
      timeoutSec: 60,
      concurrency: 2,
      maxOutputTokens: null,
      translation: { batchSentences: 24, batchCharacters: 6000, requestsPerMinute: 6 },
    }),
  );
  assert.equal(userCapped.concurrency, 2);
  assert.equal(userCapped.minInterval, 10000, 'explicit user 6 RPM ceiling (10s) is strictly honored');

  // 2. Queue AIMD behavior on 429 with explicit Retry-After=1000ms (must NOT wait 60s!):
  const pacings = [];
  let calls = 0;
  const started = Date.now();
  const items = [0, 1, 2, 3, 4, 5, 6];
  const res = await runTranslationQueue(items, {
    concurrency: 4,
    initialConcurrency: 4,
    minInterval: 20,
    initialInterval: 40,
    baseDelay: 50,
    contentRetryDelay: 20,
    signal: new AbortController().signal,
    split: (item) => (Array.isArray(item) ? item.map((x) => [x]) : [item]),
    execute: async (item, _attempt, _sig, pacing) => {
      calls++;
      pacings.push({ item, ...pacing });
      if (calls === 1) {
        // 429 with explicit Retry-After = 1000ms
        throw new TranslationError('HTTP 429', true, false, 1000, 'service', { category: 'rate-limit' });
      }
      if (item === 5 && _attempt === 0) {
        // Content error: should NOT change concurrency or trigger cooldown!
        throw new TranslationError('missing sentence', true, false, 0, 'content');
      }
    },
    onRetry: async () => {},
    onContentExhausted: async () => {},
  });

  const elapsed = Date.now() - started;
  assert.deepEqual(res.errors, []);
  assert.ok(elapsed >= 950 && elapsed < 5000, `429 respected 1s Retry-After instead of 60s freeze (took ${elapsed}ms)`);
  // Immediately after 429, concurrency dropped from 4 -> 2 and interval increased from 40 -> 72:
  const post429 = pacings[1];
  assert.equal(post429.effectiveConcurrency, 2);
  assert.ok(post429.effectiveInterval > 40);
  // After 3+ consecutive successes, AIMD stepped concurrency back up (>2):
  assert.ok(pacings.some((p, idx) => idx > 3 && p.effectiveConcurrency >= 3), 'AIMD ramps concurrency back up');
});

test('cross-tab modelSlot enforces shared TPM budget and background handoff queues unfinished manual paper task on switch', async () => {
  memStorage.clear();
  const conn = {
    endpoint: { baseUrl: 'https://tpm.example/v1' },
    view: { runtime: { concurrency: 2 } },
  };
  // Fill 11,500 of a 12,000 TPM budget: a 400-token call runs immediately, a 2,000-token call waits or aborts if cancelled
  await modelSlot(conn, new AbortController().signal, async () => 'ok', {
    estimatedTokens: 11500,
    tpmLimit: 12000,
  });
  const quick = await modelSlot(conn, new AbortController().signal, async () => 'fits', {
    estimatedTokens: 400,
    tpmLimit: 12000,
  });
  assert.equal(quick, 'fits');

  const abortOverBudget = AbortSignal.timeout(120);
  await assert.rejects(
    () =>
      modelSlot(conn, abortOverBudget, async () => 'over', {
        estimatedTokens: 2000,
        tpmLimit: 12000,
      }),
  );

  // Background continuation handoff test when switching papers vs manual pause:
  const store = new TranslationStore();
  const jobs = new ImportTranslationJobs();
  const ref = { documentId: 'bg-handoff-doc', fileVersion: 'v1' };
  await seedDocument(store, ref);

  const wokeMessages = [];
  globalThis.chrome = {
    runtime: {
      id: 'ext-test-id',
      sendMessage: async (msg) => {
        wokeMessages.push(msg);
        return { ok: true };
      },
    },
  };

  let unblockSecondBatch;
  globalThis.__packFn = (sentences) => sentences.map((s) => [s]);
  globalThis.__translateImpl = async (input, onOutput) => {
    if (input.sentences[0].id === 's0') {
      await onOutput({ raw: 'ok\n', sentences: [{ id: 's0', text: '第一句已完成', complete: true }] });
      return;
    }
    await new Promise((resolve, reject) => {
      unblockSecondBatch = resolve;
      input.signal.addEventListener('abort', () => reject(input.signal.reason));
    });
  };

  try {
    const s = new TranslationSession(ref, async () => makePaper(ref, 2), () => {});
    await s.load();
    const running = s.start('zh-CN');
    while (!unblockSecondBatch) await new Promise((r) => setTimeout(r, 15));

    // User switches paper while s1 is still in flight -> prepareToLeave + dispose enqueues background continuation!
    assert.equal(await s.dispose(), true);
    await running;

    const pending = await jobs.pending();
    const queued = pending.find((j) => j.documentId === ref.documentId);
    assert.ok(queued, 'unfinished document translation is queued for background continuation on paper switch');
    assert.equal(queued.background, true);
    assert.equal(queued.language, 'zh-CN');
    assert.equal(wokeMessages.some((m) => m.type === 'WAKE_IMPORT_TRANSLATOR'), true);

    // Explicit pauseFromReader() clears the queued job and does NOT re-enqueue on dispose:
    const s2 = new TranslationSession(ref, async () => makePaper(ref, 2), () => {});
    await s2.load();
    await s2.pauseFromReader();
    const afterPause = await jobs.pending();
    assert.equal(afterPause.some((j) => j.documentId === ref.documentId), false, 'manual pause cancels background job');
    await s2.dispose();
  } finally {
    delete globalThis.chrome;
    globalThis.__packFn = undefined;
    await jobs.close();
    await store.close();
  }
});
