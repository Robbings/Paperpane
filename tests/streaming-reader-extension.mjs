// Run after building the extension. Only a synthetic PDF and loopback model are used.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const { chromium } = await import(process.env.PAPERPANE_PLAYWRIGHT_MODULE
  ? pathToFileURL(process.env.PAPERPANE_PLAYWRIGHT_MODULE).href : 'playwright');
const extension = resolve(process.env.PAPERPANE_EXTENSION ?? '.output/edge-mv3');
const pdf = await PDFDocument.create();
const font = await pdf.embedFont(StandardFonts.Helvetica);
const sheet = pdf.addPage([550, 720]);
for (let i = 0; i < 16; i++) {
  sheet.drawText('We compare the two models on a small corpus of observations. Trial ' + i,
    { x: 40, y: 640 - i * 24, size: 11, font });
}
// Dense vector figures make consecutive fit-to-width redraws overlap.
for (let i = 0; i < 9800; i++) {
  const x = 30 + i % 47 * 10, y = 42 + i * 11 % 175;
  sheet.drawLine({ start: { x, y }, end: { x: x + 8, y: y + 2 }, thickness: 0.25 });
}
const bytes = Buffer.from(await pdf.save());
const formula = '$$\\frac{\\sum_{n=1}^m(x_{i,n}-\\bar{x}_i)(y_{j,n}-\\bar{y}_j)}{\\sqrt{\\sum_{n=1}^m(x_{i,n}-\\bar{x}_i)^2}\\sqrt{\\sum_{n=1}^m(y_{j,n}-\\bar{y}_j)^2}}=0.91$$';
const count = 4;
const server = createServer(async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') return res.writeHead(204).end();
  if (req.url === '/paper.pdf') return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(bytes);
  if (req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const question = JSON.parse(raw).messages.at(-1).content;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = content => res.write('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n');
  if (question === 'Explain the experiment' || question.startsWith('请解释以下选中文本')) {
    send('First trial. '.repeat(100) + '\n\n');
    for (let i = 0; i < count; i++) {
      const tex = i % 2 ? formula : formula.slice(1, -1);
      for (const piece of tex.match(/.{1,8}/g)) {
        if (res.destroyed) return;
        send(piece);
        await wait(42);
      }
      send('\n\n');
    }
    send('Final result.');
  } else send('[]');
  res.end('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
});
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const base = 'http://127.0.0.1:' + server.address().port;
const profile = await mkdtemp(join(tmpdir(), 'paperpane-stream-'));
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    headless: true, executablePath: process.env.PAPERPANE_CHROMIUM, viewport: { width: 1440, height: 880 },
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--load-extension=' + extension, '--disable-extensions-except=' + extension, '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
  });
  context.setDefaultTimeout(15000);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const root = 'chrome-extension://' + new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ onboarding: { welcomed: true, guided: true } }));
  const config = await context.newPage();
  await config.goto(root + '/options.html');
  await config.getByText('同步与备份', { exact: true }).first().waitFor();
  await config.evaluate(async base => {
    const db = await new Promise(ok => {
      const req = indexedDB.open('paperpane');
      req.onsuccess = () => ok(req.result);
    });
    const tx = db.transaction('meta', 'readwrite');
    const model = { id: 'm', modelId: 'fixture', label: 'Local', contextWindow: 32768, maxOutputTokens: 4096,
      endpointId: 'local', reasoning: { kind: 'none' }, vision: false, updatedAt: 'now' };
    const view = { revision: 'test', features: [{ feature: 'overview', enabled: false }],
      endpoints: [{ id: 'local', name: 'Fixture', baseUrl: base + '/v1', protocol: 'openai-chat', hasKey: false }],
      models: [model], defaultModelId: 'm', prompts: [], runtime: { timeoutSec: 120, concurrency: 3, maxOutputTokens: null },
      sync: { enabled: false, webdavUrl: '', username: '', hasPassword: false, uploadPdfs: true } };
    tx.objectStore('meta').put({ key: 'modelSettings-v1', value: { view, keys: {} } });
    await new Promise((ok, fail) => { tx.oncomplete = ok; tx.onabort = fail; });
    db.close();
  }, base);
  for (const mode of ['discussion', 'selection']) {
    const page = await context.newPage();
    await page.goto(root + '/reader.html?import=' + encodeURIComponent(base + '/paper.pdf'));
    await page.locator('.textLayer span').first().waitFor();
    await page.locator('[aria-label="讨论"]').first().click();
    const input = page.locator('textarea[aria-label="提问"]:visible').last();
    await input.waitFor();
    if (mode === 'selection') {
      const box = await page.locator('.textLayer span').nth(1).boundingBox();
      await page.mouse.move(box.x + 1, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + 110, box.y + box.height / 2, { steps: 10 });
      await page.mouse.up();
      await page.getByRole('button', { name: '解释', exact: true }).first().click();
    } else {
      await input.fill('Explain the experiment');
      await input.press('Enter');
    }
    const answer = page.locator('.pp-chat-a__text--streaming').first();
    await answer.waitFor();
    const result = await answer.evaluate(el => new Promise(resolve => {
      const viewport = el.closest('.pp-chat__viewport');
      const canvas = document.querySelector('.page canvas');
      const start = performance.now();
      let previous = viewport.scrollTop, reverse = 0, frames = 0, lost = false;
      function sample() {
        frames++;
        if (!el.isConnected || !el.textContent || !canvas.isConnected) lost = true;
        reverse = Math.max(reverse, previous - viewport.scrollTop);
        previous = viewport.scrollTop;
        if (el.classList.contains('pp-chat-a__text--streaming') && performance.now() - start < 10000)
          requestAnimationFrame(sample);
        else resolve({ frames, reverse, lost, equations: el.querySelectorAll('.katex').length,
          complete: el.textContent.includes('Final result.') });
      }
      sample();
    }));
    console.log(mode, result);
    assert(result.frames > 5 && result.complete && !result.lost);
    assert.equal(result.equations, count);
    assert(result.reverse <= 1, 'the pinned answer jumped backwards by ' + result.reverse + 'px');
    if (mode === 'discussion') {
      const display = page.getByRole('button', { name: '页面显示', exact: true });
      await display.click();
      await page.getByRole('button', { name: '适合宽度', exact: true }).click();
      await page.keyboard.press('Escape');
      const canvas = page.locator('.page .canvasWrapper canvas').first();
      await canvas.waitFor();
      await page.evaluate(() => {
        const first = document.querySelector('.page');
        window.canvasGaps = 0;
        new MutationObserver(() => {
          if (!first.querySelector('.canvasWrapper canvas')?.width) window.canvasGaps++;
        }).observe(first, { childList: true, subtree: true });
      });
      const toggle = page.locator('.pp-toolbar [aria-label$="侧栏"]').first();
      for (let i = 0; i < 2; i++) {
        const before = await canvas.elementHandle();
        await toggle.click();
        await page.waitForFunction(old => !old.isConnected, before);
        await canvas.waitFor();
      }
      assert.equal(await page.evaluate(() => window.canvasGaps), 0, 'blank page during sidebar resize');
      await display.click();
      for (const name of ['纸色', '原色']) {
        const before = await canvas.elementHandle();
        await page.locator('.pp-page-options__themes').getByRole('button', { name, exact: true }).click();
        await page.waitForFunction(old => !old.isConnected, before);
        await canvas.waitFor();
        assert.equal(await page.evaluate(() => window.canvasGaps), 0, 'blank page during theme change');
      }
    }
    await page.close();
  }
} finally {
  await context?.close();
  server.closeAllConnections();
  server.close();
  await rm(profile, { recursive: true, force: true });
}
