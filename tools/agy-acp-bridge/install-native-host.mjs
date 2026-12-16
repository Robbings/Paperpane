#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findAgyBinary } from './acp-engine.mjs';

export const NATIVE_HOST_NAME = 'com.paperpane.agy_acp';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

/** Computes Chromium's deterministic unpacked extension ID for a directory path. */
export function unpackedExtensionId(dirPath) {
  let canonical = path.resolve(dirPath);
  try {
    canonical = fs.realpathSync(canonical);
  } catch {}
  const encoding = process.platform === 'win32' ? 'utf16le' : 'utf8';
  const normalized =
    process.platform === 'win32'
      ? canonical.replace(/^[a-z]:/, (m) => m.toUpperCase())
      : canonical;
  const hash = crypto.createHash('sha256').update(Buffer.from(normalized, encoding)).digest();
  let id = '';
  for (let i = 0; i < 16; i++) {
    const byte = hash[i];
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

function browserRegistryTargets() {
  const home = os.homedir();
  if (process.platform === 'darwin') {
    const base = path.join(home, 'Library', 'Application Support');
    return [
      { name: 'Google Chrome', userData: path.join(base, 'Google', 'Chrome'), hostsDir: path.join(base, 'Google', 'Chrome', 'NativeMessagingHosts') },
      { name: 'Microsoft Edge', userData: path.join(base, 'Microsoft Edge'), hostsDir: path.join(base, 'Microsoft Edge', 'NativeMessagingHosts') },
      { name: 'Chromium', userData: path.join(base, 'Chromium'), hostsDir: path.join(base, 'Chromium', 'NativeMessagingHosts') },
      { name: 'Brave', userData: path.join(base, 'BraveSoftware', 'Brave-Browser'), hostsDir: path.join(base, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts') },
      { name: 'Arc', userData: path.join(base, 'Arc', 'User Data'), hostsDir: path.join(base, 'Arc', 'User Data', 'NativeMessagingHosts') },
    ];
  }
  if (process.platform === 'linux') {
    const cfg = path.join(home, '.config');
    return [
      { name: 'Google Chrome', userData: path.join(cfg, 'google-chrome'), hostsDir: path.join(cfg, 'google-chrome', 'NativeMessagingHosts') },
      { name: 'Chromium', userData: path.join(cfg, 'chromium'), hostsDir: path.join(cfg, 'chromium', 'NativeMessagingHosts') },
      { name: 'Microsoft Edge', userData: path.join(cfg, 'microsoft-edge'), hostsDir: path.join(cfg, 'microsoft-edge', 'NativeMessagingHosts') },
      { name: 'Brave', userData: path.join(cfg, 'BraveSoftware', 'Brave-Browser'), hostsDir: path.join(cfg, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts') },
    ];
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      {
        name: 'Google Chrome',
        userData: path.join(localAppData, 'Google', 'Chrome', 'User Data'),
        regKey: `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      },
      {
        name: 'Microsoft Edge',
        userData: path.join(localAppData, 'Microsoft', 'Edge', 'User Data'),
        regKey: `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      },
      {
        name: 'Brave',
        userData: path.join(localAppData, 'BraveSoftware', 'Brave-Browser', 'User Data'),
        regKey: `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      },
      {
        name: 'Chromium',
        userData: path.join(localAppData, 'Chromium', 'User Data'),
        regKey: `HKCU\\Software\\Chromium\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`,
      },
    ];
  }
  return [];
}

/** Scans Chromium profile Preferences for any already-loaded Paperpane extension IDs. */
function detectInstalledPaperpaneIds(targets) {
  const found = new Set();
  for (const target of targets) {
    if (!fs.existsSync(target.userData)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(target.userData, { withFileTypes: true });
    } catch {
      continue;
    }
    const profileDirs = entries
      .filter((e) => e.isDirectory() && (e.name === 'Default' || e.name.startsWith('Profile ')))
      .map((e) => path.join(target.userData, e.name));

    for (const profileDir of profileDirs) {
      for (const fileName of ['Preferences', 'Secure Preferences']) {
        const prefPath = path.join(profileDir, fileName);
        if (!fs.existsSync(prefPath)) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(prefPath, 'utf8'));
          const settings = parsed?.extensions?.settings;
          if (!settings || typeof settings !== 'object') continue;
          for (const [extId, info] of Object.entries(settings)) {
            if (!/^[a-p]{32}$/.test(extId) || !info || typeof info !== 'object') continue;
            const extPath = typeof info.path === 'string' ? info.path : '';
            const manifestName = typeof info.manifest?.name === 'string' ? info.manifest.name : '';
            if (extPath.includes('Paperpane') || /Paperpane|纸间/i.test(manifestName)) {
              found.add(extId);
            }
          }
        } catch {}
      }
    }
  }
  return [...found];
}

function defaultExtensionIds() {
  const dirs = [
    path.join(REPO_ROOT, '.output', 'chrome-mv3'),
    path.join(REPO_ROOT, '.output', 'edge-mv3'),
    path.join(REPO_ROOT, '.output', 'chrome-mv3-dev'),
    path.join(REPO_ROOT, '.output', 'edge-mv3-dev'),
  ];
  return dirs.map((d) => unpackedExtensionId(d));
}

function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function resolveStableNodeBinary() {
  if (process.platform === 'win32') return process.execPath;
  const stableNode = ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'].find((p) => {
    try {
      return fs.realpathSync(p) === fs.realpathSync(process.execPath);
    } catch {
      return false;
    }
  });
  return stableNode ?? process.execPath;
}

function parseArgs(argv) {
  const opts = { uninstall: false, extensionIds: [], agyPath: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--uninstall') opts.uninstall = true;
    else if (arg === '--extension-id' && argv[i + 1]) opts.extensionIds.push(argv[++i].trim());
    else if (arg === '--agy' && argv[i + 1]) opts.agyPath = argv[++i];
  }
  return opts;
}

export function installNativeHost(opts = {}) {
  const targets = browserRegistryTargets();
  const isWin = process.platform === 'win32';
  const configDir = isWin
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'Paperpane', 'agy-acp-bridge')
    : path.join(os.homedir(), '.config', 'paperpane-agy-bridge');
  const launcherPath = path.join(configDir, isWin ? 'native-host.cmd' : 'native-host.sh');
  const winManifestPath = path.join(configDir, `${NATIVE_HOST_NAME}.json`);

  if (opts.uninstall) {
    const removed = [];
    if (isWin) {
      for (const target of targets) {
        try {
          execFileSync('reg', ['delete', target.regKey, '/f'], { stdio: 'ignore' });
          removed.push(`${target.name}: ${target.regKey}`);
        } catch {}
      }
      if (fs.existsSync(winManifestPath)) {
        fs.unlinkSync(winManifestPath);
        removed.push(`Manifest: ${winManifestPath}`);
      }
    } else {
      for (const target of targets) {
        const manifestPath = path.join(target.hostsDir, `${NATIVE_HOST_NAME}.json`);
        if (fs.existsSync(manifestPath)) {
          fs.unlinkSync(manifestPath);
          removed.push(`${target.name}: ${manifestPath}`);
        }
      }
    }
    if (fs.existsSync(launcherPath)) {
      fs.unlinkSync(launcherPath);
      removed.push(`Launcher: ${launcherPath}`);
    }
    return { uninstalled: true, removed };
  }

  const nodeBin = resolveStableNodeBinary();
  const agyBin = findAgyBinary(opts.agyPath);
  const nativeHostScript = path.join(__dirname, 'native-host.mjs');

  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  if (isWin) {
    const cmdContent = [
      '@echo off',
      `set "AGY_BIN=${agyBin}"`,
      `"${nodeBin}" "${nativeHostScript}"`,
      '',
    ].join('\r\n');
    fs.writeFileSync(launcherPath, cmdContent, 'utf8');
  } else {
    const pathEntries = [
      ...new Set([
        path.dirname(nodeBin),
        path.dirname(agyBin),
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
      ]),
    ].filter((p) => p && p !== '.');
    const launcherContent = [
      '#!/bin/sh',
      `export PATH=${shQuote(pathEntries.join(':'))}`,
      `export AGY_BIN=${shQuote(agyBin)}`,
      `exec ${shQuote(nodeBin)} ${shQuote(nativeHostScript)}`,
      '',
    ].join('\n');
    fs.writeFileSync(launcherPath, launcherContent, { mode: 0o755 });
    fs.chmodSync(launcherPath, 0o755);
  }

  const detectedIds = detectInstalledPaperpaneIds(targets);
  const allIds = [
    ...new Set([
      ...defaultExtensionIds(),
      ...detectedIds,
      ...(opts.extensionIds ?? []).filter((id) => /^[a-p]{32}$/.test(id)),
    ]),
  ];

  const manifest = {
    name: NATIVE_HOST_NAME,
    description: 'Paperpane Native Messaging host for official Google Antigravity ACP CLI (agy acp)',
    path: launcherPath,
    type: 'stdio',
    allowed_origins: allIds.map((id) => `chrome-extension://${id}/`),
  };

  const installed = [];
  if (isWin) {
    fs.writeFileSync(winManifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    for (const target of targets) {
      if (!fs.existsSync(target.userData)) continue;
      execFileSync('reg', ['add', target.regKey, '/ve', '/t', 'REG_SZ', '/d', winManifestPath, '/f'], {
        stdio: 'ignore',
      });
      installed.push({ browser: target.name, manifestPath: `${target.regKey} -> ${winManifestPath}` });
    }
  } else {
    for (const target of targets) {
      if (!fs.existsSync(target.userData)) continue;
      fs.mkdirSync(target.hostsDir, { recursive: true });
      const manifestPath = path.join(target.hostsDir, `${NATIVE_HOST_NAME}.json`);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
      installed.push({ browser: target.name, manifestPath });
    }
  }

  return {
    uninstalled: false,
    hostName: NATIVE_HOST_NAME,
    launcherPath,
    nodeBin,
    agyBin,
    detectedIds,
    allowedOrigins: manifest.allowed_origins,
    installed,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const opts = parseArgs(process.argv.slice(2));
  const result = installNativeHost(opts);
  if (result.uninstalled) {
    console.log('已卸载 Paperpane Antigravity Native Messaging 配置:');
    for (const item of result.removed) console.log('  -', item);
  } else {
    console.log('');
    console.log('✅ Paperpane <-> Antigravity Native Messaging 注册成功');
    console.log('────────────────────────────────────────────────────────');
    console.log(`  Host 名称       : ${result.hostName}`);
    console.log(`  启动脚本        : ${result.launcherPath}`);
    console.log(`  Node 路径       : ${result.nodeBin}`);
    console.log(`  agy 路径        : ${result.agyBin}`);
    console.log(`  已注册浏览器    : ${result.installed.map((x) => x.browser).join(', ') || '未检测到已安装浏览器'}`);
    console.log(`  自动发现扩展 ID : ${result.detectedIds.length ? result.detectedIds.join(', ') : '(按构建路径计算)'}`);
    console.log(`  已授权 Origins  : ${result.allowedOrigins.length} 个`);
    console.log('────────────────────────────────────────────────────────');
    console.log('  现在无需再开终端、无需后台常驻、无需填 Token。');
    console.log('  在 Paperpane 设置中把 Antigravity 地址设为 native://com.paperpane.agy_acp 即可！');
    console.log('');
  }
}
