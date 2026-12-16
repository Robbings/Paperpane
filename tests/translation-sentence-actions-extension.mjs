import assert from 'node:assert/strict';
import http from 'node:http';
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';

// The translation pane beside the paper: sentences do not light up from the paper while the auto-highlight tool is
// on, and each sentence has a menu (right-click, or a finger held on it) to highlight it, quote it into the
// discussion or translate it alone.
const { chromium } = await import(
  process.env.PAPERPANE_PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PAPERPANE_PLAYWRIGHT_MODULE).href : 'playwright'
);
const extension = resolve(process.env.PAPERPANE_EXTENSION_DIR ?? '.output/chrome-mv3');
const profileDir = resolve(`browser-profiles/translation-sentence-actions-${Date.now()}`);

/** Each translation request: the sentences it asked for. */
const translations = [];
const server = http.createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
    res.end();
    return;
  }
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.url?.startsWith('/v1/models')) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'deepseek-v4-flash', display_name: 'DeepSeek V4 Flash' }] }));
    return;
  }
  const body = raw ? JSON.parse(raw) : undefined;
  const translating = String(body?.messages?.[0]?.content ?? '').includes('Translate scientific text');
  let sentences = [];
  try { sentences = JSON.parse(body?.messages?.find((m) => m.role === 'user')?.content ?? '{}').sentences ?? []; } catch {}
  if (translating) translations.push(sentences.map((s) => String(s.text)));
  const lines = translating
    ? sentences.map((s, i) => JSON.stringify({ id: s.id, text: `译文 ${i + 1}：这一句已经翻译。`, inferredMath: false }) + '\n')
    : ['{"id":"gist","content":"概要。"}\n'];
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const line of lines) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: line } }] })}\n\n`);
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 10 } })}\n\ndata: [DONE]\n\n`);
  res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}/v1`;

const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
const sheet = pdf.addPage([460, 560]);
sheet.drawText('1 Introduction', { x: 40, y: 500, size: 18, font });
const SENTENCES = {
  alpha: 'Alpha sentence explains the first idea of this paper clearly.',
  beta: 'Beta sentence describes the second result in some detail.',
  gamma: 'Gamma sentence closes the paragraph with a short summary.',
};
Object.values(SENTENCES).forEach((text, i) => sheet.drawText(text, { x: 40, y: 460 - i * 22, size: 11, font }));
const pdfBytes = Buffer.from(await pdf.save());

const context = await chromium.launchPersistentContext(profileDir, {
  executablePath: process.env.PAPERPANE_CHROMIUM,
  headless: true,
  hasTouch: true,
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
  await context.route('https://papers.test/sentence-actions.pdf', (route) => route.fulfill({ contentType: 'application/pdf', body: pdfBytes }));

  // A model on the local server, as in translation-pipeline-extension.mjs.
  page = await context.newPage();
  await page.goto(`${root}/options.html#models`);
  await page.getByRole('button', { name: '添加供应商', exact: true }).click();
  await page.getByRole('button', { name: '添加 DeepSeek', exact: true }).click();
  for (const [label, value] of [['API 基础地址', base], ['API 密钥', 'local-e2e-key']]) {
    const input = page.getByLabel(label, { exact: true });
    await input.click();
    await input.press('ControlOrMeta+A');
    await input.fill(value);
    await input.press('Tab');
  }
  await page.getByRole('button', { name: '添加模型', exact: true }).first().click();
  await page.locator('.pp-model-candidate').filter({ hasText: 'deepseek-flash' }).first().getByRole('checkbox').check();
  await page.getByRole('button', { name: '添加 1 个模型', exact: true }).click();
  await page.locator('.pp-set-savebar').getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText('已保存', { exact: true }).waitFor();

  await page.goto(`${root}/reader.html?import=${encodeURIComponent('https://papers.test/sentence-actions.pdf')}`);
  await page.locator('.textLayer span', { hasText: 'Beta sentence' }).waitFor();
  await page.getByRole('button', { name: '译文', exact: true }).click();
  const bySource = (key) => page.locator('.pp-tr [data-sentence]', { hasText: SENTENCES[key].split(' ')[0] + ' sentence' });
  await bySource('gamma').waitFor();
  // Found by their id: a translated sentence shows only its translation in the 译文 view.
  const ids = {};
  for (const key of Object.keys(SENTENCES)) ids[key] = await bySource(key).getAttribute('data-sentence');
  const item = (key) => page.locator(`.pp-tr [data-sentence="${ids[key]}"]`);

  async function until(fn, label, timeout = 5000) {
    const end = Date.now() + timeout;
    for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('Timed out: ' + label); await page.waitForTimeout(100); }
  }
  const cdp = await context.newCDPSession(page);
  const touch = (type, points) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: points.map(([x, y], id) => ({ x, y, id })) });
  // The paper re-renders its text layer when the pane opens and narrows it: wait for a box.
  const center = async (locator, at = 0.5) => {
    const b = await until(() => locator.boundingBox().catch(() => null), 'a box for ' + locator);
    return [b.x + b.width * at, b.y + b.height / 2];
  };
  const paperLine = (key) => page.locator('.textLayer span', { hasText: SENTENCES[key].split(' ')[0] + ' sentence' });
  /** The tint over a sentence in the paper. */
  const tinted = () => page.evaluate(() => [...document.querySelectorAll('body > svg path')].some((p) => p.getAttribute('fill') === 'var(--pp-trans-link)' && p.getAttribute('d')));
  const lit = (key) => item(key).evaluate((e) => e.dataset.active === 'true');
  const notes = () => page.evaluate(async () => {
    const db = await new Promise((res, rej) => { const r = indexedDB.open('paperpane'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    try { return await new Promise((res) => { const r = db.transaction('annotations').objectStore('annotations').getAll(); r.onsuccess = () => res(r.result.filter((a) => !a.deletedAt)); }); }
    finally { db.close(); }
  });
  const settle = () => page.waitForTimeout(250);
  const marker = async (on) => {
    const button = page.getByRole('button', { name: '自动高亮', exact: true });
    await button.click();
    await until(async () => (await button.getAttribute('data-active')) === (on ? 'true' : null), `auto-highlight ${on ? 'on' : 'off'}`);
  };

  // 1. Select mode: the pointer over a sentence in the paper lights it on both sides.
  await page.mouse.move(...(await center(paperLine('beta'))), { steps: 4 });
  await until(tinted, 'select mode: the sentence under the pointer is tinted in the paper');
  assert.ok(await lit('beta'), 'select mode: and lit in the pane');

  // 2. Auto-highlight mode: not from the paper.
  await marker(true);
  await page.mouse.move(...(await center(paperLine('beta'), 0.3)), { steps: 4 });
  await page.mouse.move(...(await center(paperLine('beta'), 0.6)), { steps: 4 });
  await settle();
  assert.equal(await tinted(), false, 'auto-highlight mode: the pointer over the paper tints nothing');
  assert.equal(await lit('beta'), false, 'auto-highlight mode: nor lights the pane');
  // From the pane, still: hovering a sentence there, and clicking it.
  await page.mouse.move(...(await center(item('alpha'))), { steps: 4 });
  await until(tinted, 'auto-highlight mode: hovering in the pane tints the original');
  await item('alpha').click();
  await settle();
  assert.ok(await tinted(), 'auto-highlight mode: a sentence clicked in the pane is tinted in the paper');
  // Marking starts: a finger on the paper clears the tint, and a tap still finds its sentence in the pane, untinted.
  await touch('touchStart', [await center(paperLine('gamma'))]);
  await touch('touchEnd', []);
  await settle();
  assert.equal(await tinted(), false, 'auto-highlight mode: touching the paper clears the tint');
  assert.ok(await item('gamma').evaluate((e) => e.classList.contains('pp-tr__s--flash')), 'auto-highlight mode: a tap on the paper still shows its sentence in the pane');
  assert.equal(await lit('gamma'), false, 'auto-highlight mode: without lighting it');
  // A mouse drag marks a highlight with no tint over the text, during or after.
  const before = (await notes()).length;
  const [x0, y0] = await center(paperLine('gamma'), 0.02), [x1] = await center(paperLine('gamma'), 0.7);
  await page.mouse.move(x0, y0, { steps: 3 });
  await page.mouse.down();
  await page.mouse.move((x0 + x1) / 2, y0, { steps: 5 });
  assert.equal(await tinted(), false, 'auto-highlight mode: no tint while dragging');
  await page.mouse.move(x1, y0, { steps: 5 });
  await page.mouse.up();
  await until(async () => (await notes()).length === before + 1, 'auto-highlight mode: the drag highlights');
  await settle();
  assert.equal(await tinted(), false, 'auto-highlight mode: no tint over the new highlight');
  await page.keyboard.press('Escape');
  await marker(false);
  await page.mouse.move(...(await center(paperLine('beta'))), { steps: 4 });
  await until(tinted, 'select mode again: the paper lights sentences');
  console.log('PASS auto-highlight mode: sentences light up from the pane only; select mode unchanged');

  // 3. Right-click a sentence: its menu. In the 对照 view, as the user asked (the 译文 view has the same menu).
  await page.locator('.pp-tr__head').getByText('对照', { exact: true }).click();
  await page.locator('.pp-tr__flow[data-mode="parallel"]').waitFor();
  const menu = page.getByRole('menu', { name: '这一句的操作' });
  const open = async (key) => { await item(key).click({ button: 'right' }); await menu.waitFor(); return (await menu.getByRole('menuitem').allInnerTexts()).map((t) => t.trim()); };
  assert.deepEqual(await open('beta'), ['高亮此句', '添加到问答', '仅翻译此句'], 'right-click opens the sentence menu');
  // Translate it alone: one request, for this sentence only.
  await menu.getByRole('menuitem', { name: '仅翻译此句' }).click();
  const consent = page.getByRole('dialog', { name: '开始翻译' });
  await consent.waitFor({ state: 'visible', timeout: 5000 }).then(() => consent.getByRole('button', { name: '翻译', exact: true }).click(), () => {});
  await until(async () => (await item('beta').innerText()).includes('这一句已经翻译'), 'the sentence is translated', 10_000);
  assert.deepEqual(translations.map((t) => t.length), [1], 'one request, with one sentence');
  assert.match(translations[0][0], /^Beta sentence/, 'and it is this sentence');
  assert.ok(await item('alpha').locator('.pp-tr__missing').count(), 'the other sentences stay untranslated');
  assert.deepEqual(await open('beta'), ['高亮此句', '添加到问答', '重新翻译此句'], 'a translated sentence offers translating again');
  await page.keyboard.press('Escape');
  console.log('PASS translate one sentence alone');

  // Highlight it: once, with its original as the quote, shown with its highlight menu; again does not double it.
  const count = (await notes()).length;
  await open('alpha');
  await menu.getByRole('menuitem', { name: '高亮此句' }).click();
  const rows = await until(async () => { const r = await notes(); return r.length === count + 1 && r; }, 'the sentence is highlighted');
  const row = rows.find((r) => r.quote === SENTENCES.alpha);
  assert.ok(row && row.kind === 'highlight', 'a highlight quoting the original sentence');
  await page.locator('.pp-reader__selmenu').waitFor();
  await open('alpha');
  await menu.getByRole('menuitem', { name: '高亮此句' }).click();
  await settle();
  assert.equal((await notes()).length, count + 1, 'highlighting it again adds nothing');
  await page.keyboard.press('Escape');
  console.log('PASS highlight one sentence');

  // Quote it into the discussion, which opens.
  await open('gamma');
  await menu.getByRole('menuitem', { name: '添加到问答' }).click();
  const composer = page.getByRole('textbox', { name: '提问', exact: true });
  await until(async () => (await composer.isVisible().catch(() => false)) && (await composer.inputValue()).includes(SENTENCES.gamma), 'the discussion opens with the sentence quoted');
  console.log('PASS add one sentence to the discussion');

  // 4. A finger held on a sentence opens its menu; lifting it neither jumps to the paper nor closes the menu.
  await page.mouse.move(5, 500);
  await touch('touchStart', [await center(item('alpha'))]);
  await page.waitForTimeout(700);
  await touch('touchEnd', []);
  await settle();
  assert.ok(await menu.isVisible(), 'holding a finger on a sentence opens its menu');
  assert.equal(await tinted(), false, 'lifting the finger does not jump to the original');
  assert.equal(await page.evaluate(() => window.getSelection().isCollapsed), true, 'and selects no word');
  await touch('touchStart', [[5, 500]]);
  await touch('touchEnd', []);
  await menu.waitFor({ state: 'hidden' });
  // A short tap still jumps to the original, with no menu; a finger that moves (scrolls) opens none either.
  await touch('touchStart', [await center(item('alpha'))]);
  await touch('touchEnd', []);
  await settle();
  assert.ok(await tinted(), 'a tap on a sentence shows its original');
  assert.equal(await menu.isVisible(), false, 'with no menu');
  const [hx, hy] = await center(item('beta'));
  await touch('touchStart', [[hx, hy]]);
  for (let i = 1; i <= 5; i++) { await touch('touchMove', [[hx, hy - i * 12]]); await page.waitForTimeout(40); }
  await page.waitForTimeout(500);
  await touch('touchEnd', []);
  await settle();
  assert.equal(await menu.isVisible(), false, 'a finger that moves opens no menu');
  console.log('PASS a finger held on a sentence opens its menu');

  assert.deepEqual(errors, []);
} catch (error) {
  console.error('BROWSER ERRORS:', errors);
  throw error;
} finally {
  await context.close();
  server.close();
  await rm(profileDir, { recursive: true, force: true }).catch(() => {});
}
