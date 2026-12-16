#!/usr/bin/env node
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAcpEngine } from './engine.mjs';

export { findAgyBinary } from './agents/antigravity.mjs';

const DEFAULT_PORT = 4318;
const DEFAULT_HOST = '127.0.0.1';
const MAX_BODY_BYTES = 25 * 1024 * 1024;

export function loadOrCreateToken({ tokenOverride, rotate = false, tokenFile } = {}) {
  if (tokenOverride) return tokenOverride.trim();
  if (process.env.AGY_ACP_TOKEN?.trim()) return process.env.AGY_ACP_TOKEN.trim();

  const file =
    tokenFile ??
    path.join(os.homedir(), '.config', 'paperpane-agy-bridge', 'token');
  if (!rotate) {
    try {
      const existing = fs.readFileSync(file, 'utf8').trim();
      if (existing.length >= 16) return existing;
    } catch {}
  }

  const generated = 'pp_acp_' + crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, generated + '\n', { mode: 0o600 });
  } catch {}
  return generated;
}

export function isAllowedOrigin(origin) {
  if (!origin) return true;
  if (
    origin.startsWith('chrome-extension://') ||
    origin.startsWith('moz-extension://') ||
    origin.startsWith('edge-extension://')
  ) {
    return true;
  }
  try {
    const u = new URL(origin);
    return (
      (u.protocol === 'http:' || u.protocol === 'https:') &&
      (u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export function createAcpBridgeServer(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const token = options.token ?? loadOrCreateToken(options);
  const engine = createAcpEngine(options);
  const active = new Map();

  const setCorsHeaders = (req, res) => {
    const origin = req.headers.origin;
    if (origin && isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
    res.setHeader('Access-Control-Max-Age', '600');
  };

  const sendJson = (res, status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(body);
  };

  const readJsonBody = (req) =>
    new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          reject(Object.assign(new Error('请求体过大'), { statusCode: 413 }));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve(text ? JSON.parse(text) : {});
        } catch {
          reject(Object.assign(new Error('无效的 JSON 请求体'), { statusCode: 400 }));
        }
      });
      req.on('error', reject);
    });

  const requireAuth = (req) => {
    const header = req.headers.authorization ?? '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return false;
    const provided = Buffer.from(match[1].trim(), 'utf8');
    const expected = Buffer.from(token, 'utf8');
    return provided.length === expected.length && crypto.timingSafeEqual(provided, expected);
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin)) {
      sendJson(res, 403, { error: { code: 'FORBIDDEN_ORIGIN', message: '不允许的请求来源。' } });
      return;
    }
    setCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${host}`);

    if (req.method === 'GET' && url.pathname === '/acp/health') {
      sendJson(res, 200, engine.health());
      return;
    }

    if (!requireAuth(req)) {
      sendJson(res, 401, {
        error: {
          code: 'INVALID_TOKEN',
          message: 'Antigravity ACP 桥接密钥无效，请填写桥接启动时显示的本地 Token。',
        },
      });
      return;
    }

    try {
      if (req.method === 'GET' && (url.pathname === '/acp/models' || url.pathname === '/models')) {
        const data = await engine.discoverModels();
        sendJson(res, 200, { data, has_more: false });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/acp/cancel') {
        const body = await readJsonBody(req);
        if (typeof body.requestId === 'string') active.get(body.requestId)?.abort();
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/acp/turn') {
        const body = await readJsonBody(req);
        const controller = new AbortController();
        const id = body.requestId ?? crypto.randomUUID();
        if (typeof id !== 'string' || active.has(id)) {
          sendJson(res, 409, { error: { message: '无效或重复的请求标识' } });
          return;
        }
        active.set(id, controller);
        if (res.destroyed) controller.abort();
        let headersSent = false;
        let finished = false;

        const ensureSse = () => {
          if (headersSent) return;
          headersSent = true;
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          });
        };

        const writeEvent = (obj) => {
          ensureSse();
          if (!res.writableEnded && !res.destroyed) {
            res.write(`data: ${JSON.stringify(obj)}\n\n`);
          }
        };

        const onClose = () => {
          if (!finished) controller.abort();
        };
        res.on('close', onClose);

        try {
          const result = await engine.runTurn({
            sessionId: body.sessionId,
            modelId: body.modelId,
            reasoning: body.reasoning,
            stateless: body.stateless === true,
            system: body.system,
            messages: body.messages,
            signal: controller.signal,
            onDelta: (text) => writeEvent({ type: 'delta', text }),
            onUsage: (usage) => writeEvent({ type: 'usage', usage }),
          });
          finished = true;
          if (!controller.signal.aborted) {
            writeEvent({ type: 'done', stopReason: result.stopReason, usage: result.usage });
            res.end();
          }
        } catch (err) {
          finished = true;
          if (!controller.signal.aborted) {
            if (!headersSent) {
              const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
              sendJson(res, status, {
                error: {
                  code: err?.errorCode ?? 'ACP_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                },
              });
            } else {
              writeEvent({
                type: 'error',
                code: err?.errorCode ?? 'ACP_ERROR',
                message: err instanceof Error ? err.message : String(err),
              });
              res.end();
            }
          }
        } finally {
          active.delete(id);
          if (!res.writableEnded && !res.destroyed) res.end();
          res.off('close', onClose);
        }
        return;
      }

      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: '接口不存在。' } });
    } catch (err) {
      const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
      sendJson(res, status, {
        error: {
          code: err?.errorCode ?? 'INTERNAL_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      });
    }
  });

  const close = async () => {
    engine.dispose();
    await new Promise((resolve) => server.close(() => resolve()));
  };

  return {
    server,
    token,
    host,
    port,
    agyCommand: engine.agyCommand,
    sandboxCwd: engine.sandboxCwd,
    start: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          resolve({
            host,
            port: typeof addr === 'object' && addr ? addr.port : port,
            token,
            agyCommand: engine.agyCommand,
          });
        });
      }),
    close,
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (arg === '--token' && argv[i + 1]) opts.tokenOverride = argv[++i];
    else if (arg === '--agy' && argv[i + 1]) opts.agyPath = argv[++i];
    else if (arg === '--rotate-token') opts.rotate = true;
    else if (arg === '--include-defaults') opts.includeDefaults = true;
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cli = parseCliArgs(process.argv.slice(2));
  const port = Number.isFinite(cli.port)
    ? cli.port
    : Number(process.env.PORT || DEFAULT_PORT);
  const bridge = createAcpBridgeServer({ ...cli, port });

  bridge
    .start()
    .then(({ host, port: boundPort, token, agyCommand }) => {
      console.log('');
      console.log('Paperpane <-> Antigravity (ACP) 本地桥接服务已启动');
      console.log('────────────────────────────────────────────────────────');
      console.log(`  服务地址 (API 地址) : http://${host}:${boundPort}`);
      console.log(`  本地密钥 (API 密钥) : ${token}`);
      console.log(`  agy 可执行文件      : ${agyCommand}`);
      console.log(`  安全隔离模式        : --sandbox + 空工作目录 + 拒绝收到的权限申请`);
      console.log('────────────────────────────────────────────────────────');
      console.log('  提示：也可运行 pnpm bridge:install-native 启用原生直连（免开终端、免填 Token）。');
      console.log('  按 Ctrl+C 停止服务。');
      console.log('');
    })
    .catch((err) => {
      console.error('启动失败:', err.message);
      process.exit(1);
    });

  const shutdown = () => {
    void bridge.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
