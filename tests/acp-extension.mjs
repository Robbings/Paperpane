import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { unpackedExtensionId } from '../tools/acp-bridge/install-native-host.mjs';
import { createAcpBridgeServer } from '../tools/acp-bridge/server.mjs';

const { chromium } = await import(
  process.env.PAPERPANE_PLAYWRIGHT_MODULE
    ? pathToFileURL(process.env.PAPERPANE_PLAYWRIGHT_MODULE).href
    : 'playwright'
);
const fixture = resolve('tests/helpers/acp-agent.mjs');
const build = resolve(process.env.PAPERPANE_EXTENSION_DIR ?? '.output/chrome-mv3');
const temp = mkdtempSync(join(tmpdir(), 'paperpane-acp-browser-'));
const token = crypto.randomUUID();
const bridge = createAcpBridgeServer({ command: process.execPath, args: [fixture], port: 0, token });
const { port } = await bridge.start();
try {
  for (const native of [false, true]) {
    const profile = join(temp, native ? 'native' : 'http');
    const extension = native ? join(temp, 'granted') : build;
    if (native) {
      // Pre-grant only in a temporary copy. Headless Chrome cannot click a permission prompt.
      cpSync(build, extension, { recursive: true });
      const path = join(extension, 'manifest.json');
      const manifest = JSON.parse(readFileSync(path));
      assert.ok(manifest.optional_permissions.includes('nativeMessaging'));
      manifest.permissions.push('nativeMessaging');
      manifest.optional_permissions = manifest.optional_permissions.filter((v) => v !== 'nativeMessaging');
      writeFileSync(path, JSON.stringify(manifest));
      const dir = join(profile, 'NativeMessagingHosts');
      mkdirSync(dir, { recursive: true });
      const agy = join(temp, 'mock-cli'),
        launcher = join(temp, 'host');
      const quote = (v) => "'" + v.replaceAll("'", "'\\''") + "'";
      writeFileSync(agy, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(fixture) + '\n', {
        mode: 0o700,
      });
      writeFileSync(
        launcher,
        '#!/bin/sh\nexport AGY_BIN=' +
          quote(agy) +
          '\nexec ' +
          quote(process.execPath) +
          ' ' +
          quote(resolve('tools/acp-bridge/native-host.mjs')) +
          '\n',
        { mode: 0o700 },
      );
      const name = 'com.paperpane.agy_acp';
      writeFileSync(
        join(dir, name + '.json'),
        JSON.stringify({
          name,
          type: 'stdio',
          description: 'Paperpane integration test',
          path: launcher,
          allowed_origins: ['chrome-extension://' + unpackedExtensionId(extension) + '/'],
        }),
      );
    }
    const ctx = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.PAPERPANE_CHROMIUM,
      headless: true,
      ignoreDefaultArgs: ['--disable-extensions'],
      args: ['--disable-extensions-except=' + extension, '--load-extension=' + extension],
    });
    try {
      const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker'));
      const page = await ctx.newPage();
      page.setDefaultTimeout(6500);
      const button = (name) => page.getByRole('button', { name, exact: true });
      await page.goto('chrome-extension://' + new URL(worker.url()).hostname + '/options.html#models');
      await button('稍后').click();
      await button('添加供应商').click();
      await button('本机 Agent').click();
      assert.equal(await page.locator('.pp-provider-preset').count(), 1);
      await button('添加 Antigravity').click();
      await page.getByText('尚未添加模型', { exact: true }).waitFor();
      assert.equal(await page.getByLabel('API 密钥', { exact: true }).count(), 0);
      if (!native) {
        await button('连接方式：浏览器原生直连').click();
        await page.getByRole('menuitemcheckbox', { name: '本机 HTTP 桥接' }).click();
        await page.getByLabel('API 基础地址', { exact: true }).fill('http://127.0.0.1:' + port);
        await page.getByLabel('API 密钥', { exact: true }).fill(token);
      }
      await button('检测连接').click();
      await page.getByText('已连接', { exact: true }).waitFor();
      await button('添加模型').first().click();
      const rows = page.locator('.pp-model-candidate');
      await rows.filter({ hasText: '跟随 Antigravity 默认模型' }).waitFor();
      assert.equal(await rows.getByRole('checkbox', { checked: true }).count(), 0);
      await rows.filter({ hasText: 'second' }).getByRole('checkbox').check();
      await button('添加 1 个模型').click();
      await button('保存').click();
      await page.getByText('已保存', { exact: true }).waitFor();
      await page.reload();
      await page.locator('.pp-provider-card').filter({ hasText: 'Antigravity' }).click();
      await page.locator('.pp-model-row').filter({ hasText: 'second' }).waitFor();
      assert.equal(await page.locator('.pp-model-row').count(), 1);
      await button('测试').click();
      await button('发送测试请求').click();
      await page.getByText(/文本测试通过/).waitFor();
      console.log('PASS', native ? 'Native' : 'HTTP', 'discovery, explicit choice, save, reload, stream');
    } finally {
      await ctx.close();
    }
  }
} finally {
  await bridge.close();
  rmSync(temp, { recursive: true, force: true });
}
