import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import { protectLlmSentence } from '../src/translation/formula-protection.ts';
import { createIncrementalDecoder, decodeTranslations } from '../src/translation/output.ts';

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { prepareTranslation, packBatches, createBatchContext } from './src/translation/task-engine';
      export { createLlmEngine } from './src/translation/engines/llm';
      export { TranslationError } from './src/translation/errors';
      export { normalizeTranslationMarkdown } from './src/translation/markdown';
    `,
    resolveDir: process.cwd(),
  },
  bundle: true,
  platform: 'node',
  format: 'esm',
  write: false,
  alias: { '@': resolve('src') },
  plugins: [
    {
      name: 'llm-mock',
      setup(b) {
        b.onLoad({ filter: /\/model-client\.ts$/ }, () => ({
          contents: `
            export function createModelClient(connection) {
              return {
                async generate() { return { elapsedMs: 0 }; },
                async translate(req, signal) {
                  return globalThis.__mockTranslate(connection, req, signal);
                }
              };
            }
          `,
        }));
      },
    },
  ],
});
const { prepareTranslation, packBatches, createBatchContext, createLlmEngine, TranslationError } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
);

const anchor = (page = 0) => ({
  documentId: 'doc-1',
  fileVersion: 'v1',
  pages: [{ pageIndex: page, rects: [{ x: 10, y: 20, width: 100, height: 12 }] }],
});

const sentence = (id, source, paragraphId = 'p1', kind = 'text', page = 0) => ({
  id,
  paragraphId,
  source,
  kind,
  anchor: anchor(page),
  approximate: false,
  warnings: [],
});

const makeResolved = (modelOverrides, runtimeOverrides = {}) => ({
    kind: 'llm',
    key: 'llm:m1',
    label: 'Test',
    revision: 'r1',
    connection: {
      key: 'k',
      endpoint: { id: 'e1', presetId: 'custom', protocol: 'openai-chat', baseUrl: 'https://api.example/v1' },
      model: {
        id: 'm1',
        endpointId: 'e1',
        modelId: 'small-ctx-model',
        label: 'Small',
        vision: false,
        reasoning: { kind: 'none' },
        showInDiscussion: true,
        ...modelOverrides,
      },
      view: {
        revision: 'r1',
        endpoints: [],
        models: [],
        defaultModelId: 'm1',
        features: [],
        prompts: [],
        runtime: { timeoutSec: 60, concurrency: 2, maxOutputTokens: null, ...runtimeOverrides },
        sync: { enabled: false, webdavUrl: '', username: '', hasPassword: false, uploadPdfs: false },
      },
    },
});

test('short context windows and small maxOutputTokens automatically scale down batch size and context budget', () => {
  // 1. Tiny 2048-token context model
  const tiny = prepareTranslation(makeResolved({ contextWindow: 2048 }), 'zh-CN');
  assert.ok(tiny.characters < 1000, `expected <1000 chars for 2k window, got ${tiny.characters}`);
  assert.ok(tiny.sentences <= 14, `expected <=14 sentences for 2k window, got ${tiny.sentences}`);
  assert.ok(tiny.maxContextCharacters < 1200, `expected compact context for 2k window, got ${tiny.maxContextCharacters}`);

  // 2. 4096-token context model
  const ctx4k = prepareTranslation(makeResolved({ contextWindow: 4096 }), 'zh-CN');
  assert.ok(ctx4k.characters > tiny.characters && ctx4k.characters < 2000);
  assert.ok(ctx4k.maxContextCharacters < 3000);

  // 3. Large 128k model with small explicit maxOutputTokens (512)
  const cappedOut = prepareTranslation(
    makeResolved({ contextWindow: 128000, maxOutputTokens: 16384 }, { maxOutputTokens: 512 }),
    'zh-CN',
  );
  assert.ok(cappedOut.characters <= 600, `small output token cap must shrink batch chars, got ${cappedOut.characters}`);
  assert.ok(cappedOut.sentences <= 10);

  // 4. Large 128k model with reasoning that CANNOT be turned off ('auto') reserves thinking room
  const autoReasoner = prepareTranslation(
    makeResolved({ contextWindow: 16384, maxOutputTokens: 2048, reasoning: { kind: 'auto' } }),
    'zh-CN',
  );
  const nonReasoner = prepareTranslation(
    makeResolved({ contextWindow: 16384, maxOutputTokens: 2048, reasoning: { kind: 'none' } }),
    'zh-CN',
  );
  assert.ok(autoReasoner.characters < nonReasoner.characters, 'always-thinking model reserves output tokens for CoT');

  // 5. Large 128k model with generous output keeps full batch limits
  const full = prepareTranslation(
    makeResolved({ contextWindow: 128000, maxOutputTokens: 32768 }),
    'zh-CN',
  );
  assert.equal(full.characters, 6000);
  assert.equal(full.sentences, 24);
  assert.equal(full.maxContextCharacters, 8000);

  // Verify packBatches splits a 3000-char page into multiple small batches for the 2k model
  const manySentences = Array.from({ length: 12 }, (_, i) =>
    sentence(`s${i}`, `Sentence ${i}: ` + 'scientific content words '.repeat(12)),
  );
  const packedTiny = packBatches(manySentences, tiny);
  const packedFull = packBatches(manySentences, full);
  assert.ok(packedTiny.length >= 4);
  assert.equal(packedFull.length, 1);
});

test('the open page gets a small first batch, then all remaining sentences exactly once', () => {
  const opening = Array.from({ length: 5 }, (_, i) => sentence('first-' + i, 'First page.', 'p1', 'text', 0));
  const current = Array.from({ length: 6 }, (_, i) => sentence('current-' + i, 'Current page.', 'p2', 'text', 2));
  const last = sentence('last', 'Last page.', 'p3', 'text', 3);
  const selected = [...opening, ...current, last];
  const limits = { characters: 3000, sentences: 24, overhead: 0 };
  assert.deepEqual(packBatches(selected, limits, 2), [current.slice(0, 3), current.slice(3), opening, [last]]);
  assert.deepEqual(packBatches(selected, limits, 9), packBatches(selected, limits));
});

test('only exceptionally long sentences are fragmented, with formulas, links, and sentence identity retained', async () => {
  const task = prepareTranslation(makeResolved({ contextWindow: 2048, maxOutputTokens: 512 }), 'zh-CN');
  const ordinary = 'Ordinary technical wording with an example and supporting data, '.repeat(12) + 'as shown.';
  assert.ok(ordinary.length > task.characters);
  const calls = [];
  const completed = [];
  globalThis.__mockTranslate = async (_connection, request) => {
    calls.push({ text: request.text, sessionId: request.sessionId });
    // Echo the source to check no text, Unicode characters, or protected tokens are dropped at the cuts.
    await request.onText(request.text);
  };
  const translate = (source, retryRound = 0) => task.engine.translate(
    { sentences: [sentence('s1', source)], context: '', language: 'zh-CN', signal: new AbortController().signal, sessionId: 'same-session', retryRound },
    async ({ sentences }) => completed.push(...sentences.filter(s => s.complete)),
  );
  await translate(ordinary, 1);
  assert.deepEqual(calls.map(c => c.text), [ordinary]);
  assert.equal(completed[0].text, ordinary);

  calls.length = 0;
  completed.length = 0;
  const formula = '$\\frac{x_i}{y} \\leq 0.05$';
  const link = 'https://example.org/archive_v1';
  const oversized = `${ordinary} ${formula}; ${'Extensive additional criteria with supporting detail, '.repeat(190)} ${link}.`;
  await translate(oversized);
  assert.ok(calls.length > 2);
  assert.ok(calls.every(c => c.text.length <= 1024 && c.sessionId === 'same-session'));
  assert.equal(calls.map(c => c.text).join(''), protectLlmSentence(oversized).masked);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].id, 's1');
  assert.ok(completed[0].text.includes(formula));
  assert.ok(completed[0].text.includes('https://example.org/archive\\_v1'));
});

test('a standalone provider length rejection refines the budget, but malformed output does not', async () => {
  const task = prepareTranslation(makeResolved({ contextWindow: 128000, maxOutputTokens: 4096 }), 'zh-CN');
  const source = 'The measurement was repeated under controlled conditions; '.repeat(26).trim();
  const requests = [];
  let result = 'malformed';
  globalThis.__mockTranslate = async (_connection, request) => {
    requests.push(request.text);
    if (result === 'malformed') return request.onText('{"id":"s1","text":"unfinished');
    if (result === 'over-limit') throw new TranslationError('length', true, false, 0, 'length');
    return request.onText('已翻译。');
  };
  const translate = () => task.engine.translate(
    { sentences: [sentence('s1', source)], context: '', language: 'zh-CN', signal: new AbortController().signal, sessionId: 's', retryRound: 1 },
    async () => {},
  );
  await assert.rejects(translate, /未返回有效译文/);
  result = 'over-limit';
  await assert.rejects(translate, /length/);
  assert.deepEqual(requests, [source, source]);
  result = 'complete';
  await translate();
  assert.ok(requests.length > 3);
  assert.equal(requests.slice(2).join(''), source);
});

test('createBatchContext includes title, section heading and split-paragraph neighbors without duplicating batch sentences', () => {
  const paper = {
    documentId: 'doc-1',
    fileVersion: 'v1',
    version: 'layout-sentences-2',
    pageCount: 2,
    warnings: [],
    sentences: [
      sentence('h0', 'Attention Is All You Need', 'b0', 'heading', 0),
      sentence('s1', 'Intro sentence.', 'p0', 'text', 0),
      sentence('h1', '3.1 Scaled Dot-Product Attention', 'b1', 'heading', 1),
      sentence('s2', 'First sentence of paragraph.', 'p1', 'text', 1),
      sentence('s3', 'Second sentence in batch.', 'p1', 'text', 1),
      sentence('s4', 'Third sentence in batch.', 'p1', 'text', 1),
      sentence('s5', 'Trailing sentence after batch.', 'p2', 'text', 1),
    ],
  };
  const ctx = createBatchContext(paper, 4000)([paper.sentences[4], paper.sentences[5]]);
  assert.match(ctx, /\[Title\] Attention Is All You Need/);
  assert.match(ctx, /\[Section\] 3\.1 Scaled Dot-Product Attention/);
  assert.match(ctx, /First sentence of paragraph\./);
  assert.match(ctx, /Trailing sentence after batch\./);
  assert.doesNotMatch(ctx, /Second sentence in batch\./, 'must not duplicate sentences already inside the batch');
  assert.equal(createBatchContext(paper, 0)([paper.sentences[4]]), '');
});

test('explicit LaTeX and links are restored while unmarked PDF formulas stay whole', () => {
  // 1. Explicit LaTeX + URL + DOI
  const src1 = 'We optimize $L(\\theta) = \\sum_{i=1}^n \\ell_i(\\theta)$ (code at https://github.com/org/my_repo_v1, DOI: 10.1145/3581783.3612000).';
  const p1 = protectLlmSentence(src1);
  assert.equal(p1.hasPlaceholders, true);
  assert.equal(p1.count, 3);
  assert.match(p1.masked, /We optimize \{v0\} \(code at \{v1\}, DOI: \{v2\}\)\./);

  // Model wraps {v0} in $...$ by mistake — must NOT turn into $$...$$ display math!
  const restored1 = p1.restoreComplete('我们优化 ${v0}$（代码见 ${v1}$，DOI：{v2}）。');
  assert.equal(restored1.ok, true);
  assert.ok(!restored1.text.includes('$$'), 'must not double-wrap $...$ into $$...$$');
  assert.ok(!restored1.text.includes('$https:'), 'a URL must not turn into math');
  assert.match(restored1.text, /\$L\(\\theta\) = \\sum_\{i=1\}\^n \\ell_i\(\\theta\)\$/);
  assert.match(restored1.text, /my\\_repo\\_v1/, 'underscores in literal URLs are Markdown-escaped');

  // PDF extraction may use spaces for implicit multiplication or flattened limits.
  for (const source of [
    'We define x_i = a b + c in the next section.',
    'Here, f(x) = ∫ 0 1 g(t) dt is the objective.',
    'For any x_i ∈ ℝ^d with α_t ≤ 0.05, convergence holds.',
  ]) {
    assert.equal(protectLlmSentence(source).masked, source);
  }

  // 3. Prose containing '=' with multi-letter English words is NOT masked so prose never goes untranslated
  const proseEq = 'Here Precision = TP / (TP + FP) measures positive predictive accuracy.';
  const p3 = protectLlmSentence(proseEq);
  assert.match(p3.masked, /Precision/, 'prose words must not be swallowed into formula placeholders');

  // 4. Dropped or invented placeholder fails strict verification
  assert.equal(p1.restoreComplete('我们优化 {v0}（缺少后两个占位符）。').ok, false);
  assert.equal(p1.restoreComplete('我们优化 {v0} {v1} {v2} {v9}。').ok, false);
  assert.equal(p1.restoreComplete('我们优化 {v0} {v0} {v1} {v2}。').ok, false);
  const draft = p1.restorePreview('我们优化 {v0}，见 ${v9}$，DOI {v', true);
  assert.match(draft, /公式或链接待核对/);
  assert.match(draft, /\$L\(/);
  assert.doesNotMatch(draft, /\{v/);
});

test('incremental NDJSON decoder matches full decoder on 1-char streaming, repairs unescaped LaTeX backslashes, and accepts JSON arrays', () => {
  const ids = new Set(['s1', 's2', 's3']);
  // Note single backslashes in raw wire string: \frac, \beta, \theta, \alpha, \in, \mathbb
  const wire =
    '```json\n' +
    '{"id":"s1","text":"最小化 $\\frac{\\alpha + \\beta}{\\theta}$ 且 $x \\in \\mathbb{R}^d$","inferredMath":false}\n' +
    '{"inferredMath":true,"id":"s2","text":"第二句 $\\nabla f(x) \\neq 0$"}\n' +
    '{"id":"extra-ignored","text":"恶意注入"}\n' +
    '{"id":"s3","text":"第三句正常完成","inferredMath":false}\n' +
    '```';

  const inc = createIncrementalDecoder(ids);
  let emissions = 0;
  for (const ch of wire) {
    const changed = inc.push(ch);
    for (const item of changed) {
      emissions++;
      assert.ok(ids.has(item.id));
    }
  }
  const final = inc.finish();
  assert.ok(emissions > 5);
  assert.equal(final.completed.size, 3);
  assert.equal(final.completed.get('s1').text, '最小化 $\\frac{\\alpha + \\beta}{\\theta}$ 且 $x \\in \\mathbb{R}^d$');
  assert.equal(final.completed.get('s2').text, '第二句 $\\nabla f(x) \\neq 0$');
  assert.equal(final.completed.get('s2').inferredMath, true);
  assert.equal(final.completed.get('s3').text, '第三句正常完成');

  // Full decoder agrees identically:
  const full = decodeTranslations(wire, ids);
  assert.deepEqual([...final.completed.entries()], [...full.entries()]);

  // JSON array fallback:
  const arr = decodeTranslations('[{"id":"s1","text":"数组一"},{"id":"s2","text":"数组二"}]', ids);
  assert.equal(arr.get('s1').text, '数组一');
  assert.equal(arr.get('s2').text, '数组二');
});

test('a missing math placeholder shows a marked draft before a protected single-sentence retry', async () => {
  const calls = [];
  globalThis.__mockTranslate = async (_conn, req) => {
    calls.push({ system: req.system, text: req.text });
    if (calls.length === 1) {
      // Round 0 batch of 2 sentences: s1 succeeds, s2 drops its {v0} placeholder!
      await req.onText(
        '{"id":"s1","text":"第一句译文","inferredMath":false}\n' +
          '{"id":"s2","text":"这是缺少公式的',
      );
      await req.onText('译文","inferredMath":false}\n');
      return;
    }
    await req.onText('当 {v');
    await req.onText('0} 时收敛。');
  };

  const conn = {
    key: 'k',
    endpoint: { id: 'e', presetId: 'deepseek', protocol: 'openai-chat', baseUrl: 'https://api.deepseek.com/v1' },
    model: { id: 'm', endpointId: 'e', modelId: 'deepseek-v4-flash', label: 'DS', vision: false, reasoning: { kind: 'none' }, showInDiscussion: true },
    view: { features: [], prompts: [], runtime: { timeoutSec: 30, concurrency: 2, maxOutputTokens: null } },
  };
  const engine = createLlmEngine(conn, { maxContextCharacters: 2000, protectFormulas: true });
  const s1 = sentence('s1', 'First plain sentence.');
  const s2 = sentence('s2', 'Converges when $x = 1$.');
  const results = new Map();
  const drafts = [];

  // Round 0: batch fails with content error because s2 dropped {v0}, while s1 completed cleanly
  await assert.rejects(
    () =>
      engine.translate(
        { sentences: [s1, s2], context: '', language: 'zh-CN', signal: new AbortController().signal, sessionId: 'u1', retryRound: 0 },
        async (out) => {
          for (const item of out.sentences) {
            if (item.complete) results.set(item.id, item.text);
            else if (item.id === 's2') drafts.push(item.text);
          }
        },
      ),
    /未完成的句子/,
  );
  assert.equal(results.get('s1'), '第一句译文');
  assert.equal(results.has('s2'), false, 'corrupted placeholder sentence must not be marked complete');
  assert.equal(drafts[0], '这是缺少公式的');
  assert.equal(drafts.at(-1), '这是缺少公式的译文 〔公式或链接待核对〕');

  // The simpler plain-Markdown request still carries the same protected formula.
  await engine.translate(
    { sentences: [s2], context: '', language: 'zh-CN', signal: new AbortController().signal, sessionId: 'u1', retryRound: 1 },
    async (out) => {
      for (const item of out.sentences) {
        assert.doesNotMatch(item.text, /\{v/);
        if (item.complete) results.set(item.id, item.text);
      }
    },
  );
  assert.equal(results.get('s2'), '当 $x = 1$ 时收敛。');
  assert.match(calls[1].system, /Do NOT output JSON/);
  assert.equal(calls[1].text, 'Converges when {v0}.');
});

test('unmarked PDF math reaches the model as a whole and can be repaired with context', async () => {
  const task = prepareTranslation(makeResolved({ contextWindow: 128000 }), 'zh-CN');
  const source = 'We define x_i = a b + c in the next section.';
  const text = '下一节定义 $x_i = ab + c$。';
  globalThis.__mockTranslate = async (_connection, request) => {
    const input = JSON.parse(request.text);
    assert.equal(input.sentences[0].text, source);
    assert.match(input.context, /implicit multiplication/);
    assert.match(request.system, /Typeset unmarked mathematical notation as LaTeX/);
    await request.onText(JSON.stringify({ id: 's1', text, inferredMath: true }));
  };
  const completed = [];
  await task.engine.translate(
    { sentences: [sentence('s1', source)], context: 'The paper uses implicit multiplication.', language: 'zh-CN', signal: new AbortController().signal, sessionId: 'math-repair' },
    async ({ sentences }) => completed.push(...sentences.filter(s => s.complete)),
  );
  assert.deepEqual(completed, [{ id: 's1', text, complete: true, inferredMath: true }]);
});
