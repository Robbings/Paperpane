import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const { chromium } = await import(
  process.env.PAPERPANE_PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PAPERPANE_PLAYWRIGHT_MODULE).href
    : 'playwright'
);
const extension = resolve(process.env.PAPERPANE_EXTENSION_DIR ?? '.output/chrome-mv3');
const out = resolve(process.env.PAPERPANE_CAPTURE_DIR ?? 'backups/translation-pipeline-validation');
const profileDir = resolve(
  process.env.PAPERPANE_PROFILE_DIR ?? `browser-profiles/translation-pipeline-${Date.now()}`,
);
await mkdir(out, { recursive: true });

const recordedRequests = [];

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    });
    res.end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : undefined;
  recordedRequests.push({ url: req.url, body });
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (req.url?.startsWith('/v1/models')) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash' }] }));
    return;
  }

  // Parse requested sentence IDs from user JSON payload and stream realistic NDJSON deltas
  const userMsg = body?.messages?.find((m) => m.role === 'user')?.content ?? '{}';
  let parsedPayload = { sentences: [] };
  try {
    parsedPayload = JSON.parse(userMsg);
  } catch {}
  const fallbackText =
    '{"id":"gist","content":"本文在严格速率约束下研究论文翻译优化 [^s1][^s2]。"}\n' +
    '{"id":"keywords","content":["模型翻译","公式保护","流式存储","自适应限流"]}\n' +
    '{"id":"summary","content":{"question":"高思考延迟与流式写放大 [^s1]","method":"关闭思考并用占位符保护公式 [^s2]","data":"双页示例论文 [^s3]","results":"快速稳定收敛 [^s5]","limits":"未报告"}}\n' +
    '{"id":"points","content":[{"title":"关闭无谓思考","text":"显著降低首字延迟 [^s1]。"},{"title":"公式原样恢复","text":"保护行内符号与链接 [^s2]。"}]}\n';
  const lines = Array.isArray(parsedPayload.sentences) && parsedPayload.sentences.length
    ? parsedPayload.sentences.map((s, idx) => {
        const tokens = [...String(s.text ?? '').matchAll(/\{[a-z0-9]+\}/gi)].map((m) => m[0]);
        const text = tokens.length
          ? `第 ${idx + 1} 句译文：最小化目标 ${tokens.join(' 与 ')} 并保持符号准确。`
          : `第 ${idx + 1} 句译文：该方法在严格约束下快速收敛。`;
        return JSON.stringify({ id: s.id, text, inferredMath: false }) + '\n';
      })
    : [fallbackText];

  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const line of lines) {
    const mid = Math.floor(line.length / 2);
    for (const part of [line.slice(0, mid), line.slice(mid)]) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: part } }] })}\n\n`);
      await new Promise((r) => setTimeout(r, 15));
    }
  }
  res.write(
    `data: ${JSON.stringify({
      choices: [{ delta: {}, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 180,
        completion_tokens: 64,
        completion_tokens_details: { reasoning_tokens: 0 },
      },
    })}\n\ndata: [DONE]\n\n`,
  );
  res.end();
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/v1`;

// Create a 2-page PDF with headings, prose, inline math and URL
const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
const p1 = pdf.addPage([460, 560]);
p1.drawText('1 Optimization Methods', { x: 40, y: 500, size: 18, font });
p1.drawText('We minimize $L(x) = x^2 + 1$ for https://example.org/fast_paper_v1.', { x: 40, y: 460, size: 11, font });
p1.drawText('Second ordinary sentence on the first page for batching.', { x: 40, y: 438, size: 11, font });
const p2 = pdf.addPage([460, 560]);
p2.drawText('2 Experimental Results', { x: 40, y: 500, size: 18, font });
p2.drawText('Our pipeline converges rapidly under strict rate limits.', { x: 40, y: 460, size: 11, font });
const pdfBytes = await pdf.save();

const context = await chromium.launchPersistentContext(profileDir, {
  executablePath: process.env.PAPERPANE_CHROMIUM,
  headless: true,
  viewport: { width: 1440, height: 1000 },
  ignoreDefaultArgs: ['--disable-extensions'],
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
context.setDefaultTimeout(20_000);
const errors = [];
context.on('page', (p) => p.on('pageerror', (e) => errors.push(e.message)));

let page;
try {
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const root = `chrome-extension://${new URL(worker.url()).host}`;
  await worker.evaluate(() => chrome.storage.local.set({ onboarding: { welcomed: true, guided: true } }));
  await context.route('https://papers.test/translation-e2e.pdf', (route) =>
    route.fulfill({ contentType: 'application/pdf', body: Buffer.from(pdfBytes) }),
  );

  // 1. Configure DeepSeek model with high defaultReasoning (for Discussion) pointed at local server
  page = await context.newPage();
  await page.goto(`${root}/options.html#models`);
  await page.getByRole('button', { name: '添加供应商', exact: true }).click();
  await page.getByRole('button', { name: '添加 DeepSeek', exact: true }).click();

  const fillField = async (label, val) => {
    const input = page.getByLabel(label, { exact: true });
    await input.click();
    await input.press('ControlOrMeta+A');
    await input.fill(val);
    await input.press('Tab');
  };
  await fillField('API 基础地址', base);
  await fillField('API 密钥', 'local-e2e-key');

  await page.getByRole('button', { name: '添加模型', exact: true }).first().click();
  await page
    .locator('.pp-model-candidate')
    .filter({ hasText: 'deepseek-flash' })
    .first()
    .getByRole('checkbox')
    .check();
  await page.getByRole('button', { name: '添加 1 个模型', exact: true }).click();

  // Verify DeepSeek ModelEditor now exposes explicit '关闭' alongside low/high/max, and set defaultReasoning='high'
  await page.locator('.pp-model-row').first().getByRole('button', { name: '编辑', exact: true }).click();
  await page.getByRole('button', { name: /^默认思考设置：/ }).click();
  assert.ok(await page.getByRole('menuitemcheckbox', { name: '关闭', exact: true }).isVisible());
  await page.getByRole('menuitemcheckbox', { name: 'high', exact: true }).click();
  await page.getByRole('button', { name: '完成', exact: true }).click();

  await page.locator('.pp-set-savebar').getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('已保存', { exact: true }).waitFor();
  console.log('PASS: DeepSeek model exposes explicit off option and saves high discussion reasoning');

  // 2. Verify Translation settings section UI (light, dark, mobile 390px) & persistence
  await page.goto(`${root}/options.html#translation`);
  await page.getByText('大模型翻译设置', { exact: true }).click();
  await page.getByText('思考模式', { exact: true }).waitFor();
  await page.getByText('保护行内公式与链接', { exact: true }).waitFor();
  await page.getByText('切换论文时后台继续', { exact: true }).waitFor();

  await page.screenshot({ path: resolve(out, 'translation-settings-light.png'), animations: 'disabled' });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await page.screenshot({ path: resolve(out, 'translation-settings-dark.png'), animations: 'disabled' });
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: resolve(out, 'translation-settings-mobile.png'), animations: 'disabled' });
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
    false,
    'no horizontal overflow on 390px mobile settings page',
  );
  await page.setViewportSize({ width: 1440, height: 1000 });
  console.log('PASS: Translation settings UI verified across desktop light, dark, and 390px mobile');

  // 3. End-to-end Reader translation flow
  await page.goto(`${root}/reader.html?import=${encodeURIComponent('https://papers.test/translation-e2e.pdf')}`);
  await page.locator('.textLayer span').first().waitFor();

  // Open translation pane and start full-paper translation
  await page.getByRole('button', { name: '译文', exact: true }).click();
  await page.getByRole('button', { name: '翻译全文', exact: true }).click();

  const confirmDialog = page.getByRole('dialog', { name: '开始翻译' });
  await confirmDialog.waitFor({ state: 'visible', timeout: 5000 });
  await confirmDialog.getByRole('button', { name: '翻译', exact: true }).click();
  await confirmDialog.waitFor({ state: 'hidden', timeout: 5000 });

  // Wait for all pages to complete
  await page.getByRole('button', { name: '重新翻译全文', exact: true }).waitFor({ timeout: 20_000 });

  // Verify wire requests for translation sent thinking: { type: "disabled" } while Overview kept reasoning_effort: 'high'!
  const translationCalls = recordedRequests.filter(
    (r) => r.url?.endsWith('/chat/completions') && String(r.body?.messages?.[0]?.content ?? '').includes('Translate scientific text'),
  );
  const overviewCalls = recordedRequests.filter(
    (r) => r.url?.endsWith('/chat/completions') && !String(r.body?.messages?.[0]?.content ?? '').includes('Translate scientific text'),
  );
  assert.ok(overviewCalls.length >= 1, 'overview generation also ran');
  assert.equal(overviewCalls[0].body.reasoning_effort, 'high', 'non-translation AI feature preserved model high reasoning');
  assert.ok(translationCalls.length >= 2, 'dispatched translation batches');
  for (const call of translationCalls) {
    assert.deepEqual(call.body.thinking, { type: 'disabled' }, 'translation explicitly disabled DeepSeek thinking');
    assert.equal(call.body.reasoning_effort, undefined, 'discussion high effort did not leak into translation');
  }
  const firstPayload = JSON.parse(translationCalls[0].body.messages.find((m) => m.role === 'user').content);
  assert.ok(
    JSON.stringify(firstPayload.sentences).includes('{v0}'),
    'inline formula and URL were masked with placeholders in wire payload',
  );

  // Verify KaTeX formula & URL rendered back cleanly in the Reader TranslationPane!
  assert.ok((await page.locator('.pp-tr .katex').count()) >= 1, 'restored inline LaTeX rendered via KaTeX');
  assert.match(await page.locator('.pp-tr').innerText(), /fast_paper_v1/);
  await page.screenshot({ path: resolve(out, 'reader-translation-light.png'), animations: 'disabled' });

  // Switch to parallel bilingual mode and dark mode
  await page.locator('.pp-tr__head').getByText('对照', { exact: true }).click();
  await page.evaluate(() => (document.documentElement.dataset.theme = 'dark'));
  await page.screenshot({ path: resolve(out, 'reader-translation-parallel-dark.png'), animations: 'disabled' });

  // Reload reader and verify durable persistence without making new API calls
  const countBeforeReload = translationCalls.length;
  await page.reload();
  await page.locator('.textLayer span').first().waitFor();
  await page.getByRole('button', { name: '译文', exact: true }).click();
  await page.getByRole('button', { name: '重新翻译全文', exact: true }).waitFor({ timeout: 10_000 });
  assert.equal(
    recordedRequests.filter(
      (r) => r.url?.endsWith('/chat/completions') && String(r.body?.messages?.[0]?.content ?? '').includes('Translate scientific text'),
    ).length,
    countBeforeReload,
    'reloading reader restores persisted translation without extra API requests',
  );

  assert.deepEqual(errors, []);
  console.log('PASS: End-to-end MV3 Reader translation, thinking override, formula protection, KaTeX rendering, and persistence');
} catch (err) {
  console.error('ALL PAGES:', context.pages().map((x) => x.url()));
  console.error('RECORDED REQUESTS COUNT:', recordedRequests.length);
  console.error('BROWSER ERRORS:', errors);
  console.error('PAGE TEXT:', (await page?.evaluate(() => document.body.innerText).catch((e) => 'ERR:' + e.message))?.slice(0, 3000));
  await page?.screenshot({ path: resolve(out, 'e2e-failure-reader.png') }).catch(() => {});
  throw err;
} finally {
  await context.close();
  server.close();
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}
