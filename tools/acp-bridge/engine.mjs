import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_CACHED_SESSIONS = 20;
const MODELS_CACHE_MS = 5 * 60 * 1000;
const PROTOCOL_VERSION = 1;

export function findAgyBinary(preferred) {
  const candidates = [
    preferred,
    process.env.AGY_BIN,
    path.join(os.homedir(), '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {}
  }
  return 'agy';
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function parseDataUrl(dataUrl) {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

function userMessagesDigest(messages) {
  return sha256(
    JSON.stringify(
      messages
        .filter((m) => m.role === 'user')
        .map((m) => ({
          text: m.text ?? '',
          images: (m.images ?? []).map((img) => sha256(img)),
        })),
    ),
  );
}

function extractPaperEvidence(system) {
  const marker = 'PAPER EVIDENCE:\n';
  const idx = typeof system === 'string' ? system.indexOf(marker) : -1;
  return idx >= 0 ? system.slice(idx + marker.length).trim() : '';
}

function buildPromptBlocks(messages, { includeHistory, updatedEvidence } = {}) {
  const blocks = [];
  if (updatedEvidence) {
    blocks.push({
      type: 'text',
      text: `Updated paper evidence for this follow-up question:\n${updatedEvidence}\n`,
    });
  }

  if (includeHistory && messages.length > 1) {
    const prior = messages
      .slice(0, -1)
      .map((m) => `${m.role === 'assistant' ? 'Assistant' : 'User'}: ${m.text || ''}`)
      .join('\n\n');
    if (prior.trim()) {
      blocks.push({
        type: 'text',
        text: `Previous conversation context:\n${prior}\n\nLatest user question:`,
      });
    }
    const last = messages.at(-1);
    if (last?.text) blocks.push({ type: 'text', text: last.text });
    for (const img of last?.images ?? []) {
      const parsed = parseDataUrl(img);
      if (parsed) blocks.push({ type: 'image', mimeType: parsed.mimeType, data: parsed.data });
    }
  } else {
    for (const msg of messages) {
      if (msg.text) blocks.push({ type: 'text', text: msg.text });
      for (const img of msg.images ?? []) {
        const parsed = parseDataUrl(img);
        if (parsed) blocks.push({ type: 'image', mimeType: parsed.mimeType, data: parsed.data });
      }
    }
  }

  if (!blocks.length) {
    blocks.push({ type: 'text', text: ' ' });
  }
  return blocks;
}

function pickRejectPermissionOutcome(params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const preferred =
    options.find((o) => o?.kind === 'reject_always') ??
    options.find((o) => o?.kind === 'reject_once');
  if (preferred?.optionId) {
    return { outcome: { outcome: 'selected', optionId: preferred.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const input = raw.inputTokens ?? raw.input_tokens;
  const output = raw.outputTokens ?? raw.output_tokens;
  const cached = raw.cachedReadTokens ?? raw.cached_read_tokens;
  const reasoning = raw.thoughtTokens ?? raw.thought_tokens;
  const out = {};
  if (typeof input === 'number') out.input = input;
  if (typeof output === 'number') out.output = output;
  if (typeof cached === 'number') out.cached = cached;
  if (typeof reasoning === 'number') out.reasoning = reasoning;
  return Object.keys(out).length ? out : undefined;
}

function extractModelsFromSession(sessionResult) {
  const configOptions = Array.isArray(sessionResult?.configOptions)
    ? sessionResult.configOptions
    : [];
  const modelOpt = configOptions.find((o) => o?.id === 'model' || o?.category === 'model');
  const thoughtOpt = configOptions.find(
    (o) => o?.id === 'thought_level' || o?.category === 'thought_level',
  );
  const available = Array.isArray(sessionResult?.models?.availableModels)
    ? sessionResult.models.availableModels
    : [];

  const effortLevels = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o) => o?.value).filter((v) => typeof v === 'string')
    : [];

  const effortCap = effortLevels.length
    ? {
        supported: true,
        ...Object.fromEntries(effortLevels.map((lvl) => [lvl, { supported: true }])),
      }
    : undefined;

  if (Array.isArray(modelOpt?.options) && modelOpt.options.length) {
    return modelOpt.options
      .filter((o) => typeof o?.value === 'string' && o.value.trim())
      .map((o) => {
        const prefix = o.value + '-';
        const matchingSuffixes = available
          .map((m) => m?.modelId)
          .filter((id) => typeof id === 'string' && id.startsWith(prefix))
          .map((id) => id.slice(prefix.length))
          .filter((s) => ['low', 'medium', 'high', 'xhigh'].includes(s));
        const levels = matchingSuffixes.length ? matchingSuffixes : effortLevels;
        const perModelEffort = levels.length
          ? {
              supported: true,
              ...Object.fromEntries(levels.map((lvl) => [lvl, { supported: true }])),
            }
          : effortCap;
        return {
          id: o.value,
          display_name: `Antigravity · ${o.name || o.value}`,
          max_input_tokens: 1_048_576,
          max_tokens: 65_536,
          capabilities: {
            image_input: { supported: true },
            ...(perModelEffort ? { effort: perModelEffort } : {}),
          },
        };
      });
  }

  if (available.length) {
    return available
      .filter((m) => typeof m?.modelId === 'string' && m.modelId.trim())
      .map((m) => ({
        id: m.modelId,
        display_name: `Antigravity · ${m.name || m.modelId}`,
        max_input_tokens: 1_048_576,
        max_tokens: 65_536,
        capabilities: { image_input: { supported: true } },
      }));
  }

  return [
    {
      id: 'default',
      display_name: 'Antigravity (Default)',
      max_input_tokens: 1_048_576,
      max_tokens: 65_536,
      capabilities: { image_input: { supported: true } },
    },
  ];
}

class AcpClient {
  constructor({ command, args, cwd, env }) {
    this.command = command;
    this.args = args;
    this.cwd = cwd;
    this.env = env;
    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map();
    this.updateListeners = new Map();
    this.initPromise = null;
    this.agentInfo = null;
    this.agentCapabilities = null;
    this.closed = false;
  }

  async ensureStarted() {
    if (this.closed) throw new Error('ACP bridge is shutting down.');
    if (this.initPromise) return this.initPromise;
    this.initPromise = this._start().catch((err) => {
      this.initPromise = null;
      throw err;
    });
    return this.initPromise;
  }

  async _start() {
    const child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    let stderrTail = '';
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + chunk.toString()).slice(-4000);
    });

    const failAll = (reason) => {
      if (this.child === child) {
        this.child = null;
        this.initPromise = null;
      }
      for (const [, entry] of this.pending) {
        entry.reject(reason);
      }
      this.pending.clear();
    };

    child.on('error', (err) => {
      const wrapped =
        err.code === 'ENOENT'
          ? Object.assign(
              new Error(
                `未找到 Antigravity CLI (${this.command})，请先安装官方 agy CLI。`,
              ),
              { statusCode: 503, errorCode: 'AGY_NOT_FOUND' },
            )
          : err;
      failAll(wrapped);
    });

    child.on('exit', (code, sig) => {
      const msg = stderrTail.trim()
        ? `agy acp 进程已退出 (code=${code ?? sig}): ${stderrTail.trim().split('\n').at(-1)}`
        : `agy acp 进程已退出 (code=${code ?? sig})`;
      failAll(Object.assign(new Error(msg), { statusCode: 503, errorCode: 'ACP_EXITED' }));
    });

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => this._handleLine(line));

    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'Paperpane', version: '0.1.5' },
    });
    this.agentInfo = result?.agentInfo ?? null;
    this.agentCapabilities = result?.agentCapabilities ?? null;
    return result;
  }

  _send(message) {
    if (!this.child || !this.child.stdin.writable) {
      throw Object.assign(new Error('agy acp 子进程未就绪。'), {
        statusCode: 503,
        errorCode: 'ACP_NOT_READY',
      });
    }
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      try {
        this._send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  notify(method, params) {
    try {
      this._send({ jsonrpc: '2.0', method, params });
    } catch {}
  }

  subscribeSession(acpSessionId, listener) {
    this.updateListeners.set(acpSessionId, listener);
    return () => {
      if (this.updateListeners.get(acpSessionId) === listener) {
        this.updateListeners.delete(acpSessionId);
      }
    };
  }

  _handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (msg.id !== undefined && msg.method === undefined) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        const message = String(msg.error.message ?? 'ACP 请求失败');
        const authRequired =
          msg.error.code === -32000 || /authentication required|not logged in/i.test(message);
        const err = Object.assign(
          new Error(
            authRequired
              ? 'Antigravity CLI 尚未登录，请在终端运行 `agy acp --login` 登录后重试。'
              : message,
          ),
          {
            statusCode: authRequired ? 401 : 502,
            errorCode: authRequired ? 'AUTH_REQUIRED' : `ACP_${msg.error.code ?? 'ERROR'}`,
          },
        );
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'session/update' && msg.id === undefined) {
      const sid = msg.params?.sessionId;
      const listener = sid ? this.updateListeners.get(sid) : undefined;
      if (listener) listener(msg.params?.update);
      return;
    }

    if (msg.method !== undefined && msg.id !== undefined) {
      if (msg.method === 'session/request_permission') {
        this._send({
          jsonrpc: '2.0',
          id: msg.id,
          result: pickRejectPermissionOutcome(msg.params),
        });
      } else {
        this._send({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: 'Method disabled in read-only Paperpane client' },
        });
      }
    }
  }

  dispose() {
    this.closed = true;
    try {
      this.rl?.close();
    } catch {}
    if (this.child && !this.child.killed) {
      try {
        this.child.kill('SIGTERM');
      } catch {}
    }
    this.child = null;
    this.initPromise = null;
  }
}

export function createAcpEngine(options = {}) {
  const agyCommand = options.command ?? findAgyBinary(options.agyPath);
  const includeDefaults =
    options.includeDefaults ?? process.env.AGY_INCLUDE_DEFAULTS === '1';
  const agyArgs = options.args ?? [
    'acp',
    '--stdio',
    '--sandbox',
    ...(includeDefaults ? [] : ['--include-default-customizations=false']),
  ];
  const sandboxCwd = options.cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'paperpane-acp-cwd-'));
  const ownsCwd = !options.cwd;

  const client = new AcpClient({
    command: agyCommand,
    args: agyArgs,
    cwd: sandboxCwd,
    env: options.env,
  });

  /** @type {Map<string, any>} */
  const sessions = new Map();
  /** @type {Map<string, string>} active paperpaneSessionId -> acpSessionId (includes stateless turns) */
  const activeAcpByKey = new Map();
  let cachedModels = null;

  const evictIdleSessions = async () => {
    const now = Date.now();
    for (const [key, entry] of sessions) {
      if (!entry.busy && now - entry.lastUsedAt > SESSION_IDLE_MS) {
        sessions.delete(key);
        client.request('session/close', { sessionId: entry.acpSessionId }).catch(() => {});
      }
    }
    while (sessions.size > MAX_CACHED_SESSIONS) {
      const oldest = [...sessions.entries()]
        .filter(([, v]) => !v.busy)
        .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
      if (!oldest) break;
      sessions.delete(oldest[0]);
      client.request('session/close', { sessionId: oldest[1].acpSessionId }).catch(() => {});
    }
  };

  const cleanupTimer = setInterval(() => {
    void evictIdleSessions();
  }, 60_000);
  cleanupTimer.unref();

  const applyModelAndReasoning = async (entry, modelId, reasoning) => {
    const configOptions = entry.configOptions ?? [];
    const modelOpt = configOptions.find((o) => o?.id === 'model' || o?.category === 'model');
    if (modelId && modelId !== 'default') {
      const supportedValues = new Set((modelOpt?.options ?? []).map((o) => o?.value));
      if (modelOpt && supportedValues.has(modelId)) {
        if (modelOpt.currentValue !== modelId) {
          const res = await client.request('session/set_config_option', {
            sessionId: entry.acpSessionId,
            configId: modelOpt.id,
            value: modelId,
          });
          if (Array.isArray(res?.configOptions)) entry.configOptions = res.configOptions;
        }
      } else if (entry.availableModels.some((m) => m?.modelId === modelId)) {
        await client.request('session/set_model', {
          sessionId: entry.acpSessionId,
          modelId,
        });
      }
    }

    if (reasoning && reasoning !== 'default' && reasoning !== 'auto') {
      const thoughtOpt = (entry.configOptions ?? []).find(
        (o) => o?.id === 'thought_level' || o?.category === 'thought_level',
      );
      const valid = new Set((thoughtOpt?.options ?? []).map((o) => o?.value));
      if (thoughtOpt && valid.has(reasoning) && thoughtOpt.currentValue !== reasoning) {
        const res = await client.request('session/set_config_option', {
          sessionId: entry.acpSessionId,
          configId: thoughtOpt.id,
          value: reasoning,
        });
        if (Array.isArray(res?.configOptions)) entry.configOptions = res.configOptions;
      }
    }
    entry.modelId = modelId || 'default';
    entry.reasoning = reasoning || '';
  };

  const discoverModels = async () => {
    if (cachedModels && Date.now() - cachedModels.at < MODELS_CACHE_MS) {
      return cachedModels.data;
    }
    await client.ensureStarted();
    const created = await client.request('session/new', {
      cwd: sandboxCwd,
      mcpServers: [],
    });
    const data = extractModelsFromSession(created);
    if (created?.sessionId) {
      client.request('session/close', { sessionId: created.sessionId }).catch(() => {});
    }
    cachedModels = { at: Date.now(), data };
    return data;
  };

  const cancel = (sessionKey) => {
    const acpSid =
      activeAcpByKey.get(sessionKey) ?? sessions.get(sessionKey)?.acpSessionId;
    if (acpSid) {
      client.notify('session/cancel', { sessionId: acpSid });
    }
  };

  const runTurn = async ({
    sessionId,
    modelId: rawModelId,
    reasoning: rawReasoning,
    stateless = false,
    system: rawSystem,
    messages,
    onDelta,
    onUsage,
    signal,
  }) => {
    if (!Array.isArray(messages) || !messages.length) {
      throw Object.assign(new Error('消息不能为空。'), {
        statusCode: 400,
        errorCode: 'INVALID_INPUT',
      });
    }

    const sessionKey = String(sessionId || crypto.randomUUID());
    const modelId = typeof rawModelId === 'string' ? rawModelId.trim() : 'default';
    const reasoning = typeof rawReasoning === 'string' ? rawReasoning.trim() : '';
    const system = typeof rawSystem === 'string' ? rawSystem : '';

    await client.ensureStarted();
    await evictIdleSessions();

    const evidence = extractPaperEvidence(system);
    const systemBase = evidence
      ? system.slice(0, system.indexOf('PAPER EVIDENCE:\n'))
      : system;
    const systemBaseHash = sha256(systemBase);
    const evidenceHash = sha256(evidence);

    let entry = stateless ? undefined : sessions.get(sessionKey);
    if (entry?.busy) {
      throw Object.assign(new Error('当前会话正在生成回答，请稍候或先停止。'), {
        statusCode: 409,
        errorCode: 'BUSY',
      });
    }

    const canReuse =
      !stateless &&
      !!entry &&
      entry.modelId === (modelId || 'default') &&
      entry.systemBaseHash === systemBaseHash &&
      messages.length > entry.sentCount &&
      userMessagesDigest(messages.slice(0, entry.sentCount)) === entry.prefixDigest;

    let promptBlocks;
    if (!canReuse) {
      if (!stateless && entry?.acpSessionId) {
        sessions.delete(sessionKey);
        client.request('session/close', { sessionId: entry.acpSessionId }).catch(() => {});
      }
      const created = await client.request('session/new', {
        cwd: sandboxCwd,
        mcpServers: [],
        ...(system
          ? { _meta: { antigravity: { systemPrompt: { append: system } } } }
          : {}),
      });
      entry = {
        acpSessionId: created.sessionId,
        modelId: modelId || 'default',
        reasoning,
        systemBaseHash,
        evidenceHash,
        sentCount: 0,
        prefixDigest: '',
        configOptions: Array.isArray(created.configOptions) ? created.configOptions : [],
        availableModels: Array.isArray(created.models?.availableModels)
          ? created.models.availableModels
          : [],
        lastUsedAt: Date.now(),
        busy: false,
      };
      if (!stateless) sessions.set(sessionKey, entry);
      await applyModelAndReasoning(entry, modelId, reasoning);
      promptBlocks = buildPromptBlocks(messages, { includeHistory: true });
    } else {
      await applyModelAndReasoning(entry, modelId, reasoning);
      const newMessages = messages.slice(entry.sentCount);
      const evidenceChanged = evidence && entry.evidenceHash !== evidenceHash;
      promptBlocks = buildPromptBlocks(newMessages, {
        includeHistory: false,
        updatedEvidence: evidenceChanged ? evidence : undefined,
      });
      if (evidenceChanged) entry.evidenceHash = evidenceHash;
    }

    entry.busy = true;
    entry.lastUsedAt = Date.now();
    activeAcpByKey.set(sessionKey, entry.acpSessionId);

    let streamedText = '';
    let latestUsage;
    const onAbort = () => {
      client.notify('session/cancel', { sessionId: entry.acpSessionId });
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    const unsubscribe = client.subscribeSession(entry.acpSessionId, (update) => {
      if (!update || signal?.aborted) return;
      if (
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content?.type === 'text' &&
        typeof update.content.text === 'string' &&
        update.content.text.length > 0
      ) {
        streamedText += update.content.text;
        onDelta?.(update.content.text);
      } else if (update.sessionUpdate === 'usage_update') {
        const u = normalizeUsage(update._meta?.antigravity?.turnUsage);
        if (u) {
          latestUsage = u;
          onUsage?.(u);
        }
      }
    });

    try {
      const result = await client.request('session/prompt', {
        sessionId: entry.acpSessionId,
        prompt: promptBlocks,
      });
      const finalUsage = normalizeUsage(result?.usage) ?? latestUsage;
      const stopReason = result?.stopReason ?? 'end_turn';
      if (stateless) {
        client.request('session/close', { sessionId: entry.acpSessionId }).catch(() => {});
      } else if (stopReason === 'end_turn' && streamedText) {
        entry.sentCount = messages.length + 1;
        entry.prefixDigest = userMessagesDigest(messages);
      } else {
        sessions.delete(sessionKey);
        client.request('session/close', { sessionId: entry.acpSessionId }).catch(() => {});
      }
      return { stopReason, usage: finalUsage };
    } catch (err) {
      if (!stateless) sessions.delete(sessionKey);
      client.request('session/close', { sessionId: entry.acpSessionId }).catch(() => {});
      throw err;
    } finally {
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      if (activeAcpByKey.get(sessionKey) === entry.acpSessionId) {
        activeAcpByKey.delete(sessionKey);
      }
      entry.busy = false;
      entry.lastUsedAt = Date.now();
    }
  };

  const health = () => ({
    ok: true,
    protocol: 'antigravity-acp',
    agentInfo: client.agentInfo,
    sessions: sessions.size,
  });

  const dispose = () => {
    clearInterval(cleanupTimer);
    for (const [, entry] of sessions) {
      client.request('session/close', { sessionId: entry.acpSessionId }).catch(() => {});
    }
    sessions.clear();
    activeAcpByKey.clear();
    client.dispose();
    if (ownsCwd) {
      try {
        fs.rmSync(sandboxCwd, { recursive: true, force: true });
      } catch {}
    }
  };

  return {
    agyCommand,
    sandboxCwd,
    health,
    discoverModels,
    runTurn,
    cancel,
    dispose,
  };
}
