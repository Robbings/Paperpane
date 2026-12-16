import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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

function extractModelsFromSession(sessionResult, capabilities) {
  const configOptions = Array.isArray(sessionResult?.configOptions) ? sessionResult.configOptions : [];
  const image = capabilities?.promptCapabilities?.image;
  const window = getWindow(configOptions);
  const modelOpt = configOptions.find((o) => o?.id === 'model' || o?.category === 'model');
  const thoughtOpt = configOptions.find((o) => o?.id === 'thought_level' || o?.category === 'thought_level');
  const available = Array.isArray(sessionResult?.models?.availableModels)
    ? sessionResult.models.availableModels
    : [];

  const effortLevels = Array.isArray(thoughtOpt?.options)
    ? thoughtOpt.options.map((o) => o?.value).filter((v) => typeof v === 'string')
    : [];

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
        const levels = matchingSuffixes.length
          ? matchingSuffixes
          : o.value === modelOpt.currentValue
            ? effortLevels
            : [];
        const perModelEffort = levels.length
          ? {
              supported: true,
              ...Object.fromEntries(levels.map((lvl) => [lvl, { supported: true }])),
            }
          : undefined;
        return {
          id: o.value,
          display_name: `Antigravity · ${o.name || o.value}`,
          context_window: o.value === modelOpt.currentValue ? window : undefined,
          capabilities: {
            image_input: { supported: image },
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
        context_window: m.modelId === sessionResult.models.currentModelId ? window : undefined,
        capabilities: { image_input: { supported: image } },
      }));
  }

  return [];
}

function getWindow(options) {
  const raw = options.find((o) => o.id === 'context_size')?.currentValue;
  const size = /^(\d+)([km]?)$/i.exec(String(raw));
  if (!size) return;
  return Number(size[1]) * ({ k: 1000, m: 1000000 }[size[2].toLowerCase()] ?? 1);
}

const option = (entry, key) => entry.configOptions.find((o) => o.id === key || o.category === key);
const supports = (opt, value) => opt?.options?.some((o) => o.value === value);
function modelError(modelId) {
  return Object.assign(new Error('无法确认所选模型 ' + modelId + '，请重新获取模型列表。'), {
    statusCode: 422,
    errorCode: 'MODEL_UNAVAILABLE',
  });
}

async function configure(client, entry, modelId, reasoning, signal) {
  const sessionId = entry.acpSessionId;
  const apply = async (opt, value) => {
    signal?.throwIfAborted();
    const res = await client.request(
      'session/set_config_option',
      { sessionId, configId: opt.id, value },
      signal,
    );
    if (Array.isArray(res?.configOptions)) entry.configOptions = res.configOptions;
  };
  const current = () => option(entry, 'model')?.currentValue ?? entry.currentModelId;
  if (modelId !== 'default' && current() !== modelId) {
    const model = option(entry, 'model');
    if (supports(model, modelId)) {
      await apply(model, modelId);
    } else if (!model && entry.availableModels.some((m) => m.modelId === modelId)) {
      const result = await client.request('session/set_model', { sessionId, modelId }, signal);
      entry.currentModelId = result?.currentModelId ?? result?.models?.currentModelId;
    } else throw modelError(modelId);
  }
  if (modelId !== 'default' && current() !== modelId) throw modelError(modelId);
  const thought = option(entry, 'thought_level');
  if (reasoning && supports(thought, reasoning) && thought.currentValue !== reasoning) {
    await apply(thought, reasoning);
  }
  if (modelId !== 'default' && current() !== modelId) throw modelError(modelId);
  entry.contextWindow = getWindow(entry.configOptions);
}

export const antigravity = {
  protocol: 'antigravity-acp',
  command: findAgyBinary,
  args(includeDefaults = process.env.AGY_INCLUDE_DEFAULTS === '1') {
    return [
      'acp',
      '--stdio',
      '--sandbox',
      ...(includeDefaults ? [] : ['--include-default-customizations=false']),
    ];
  },
  startError(err, command) {
    return err.code === 'ENOENT'
      ? Object.assign(new Error('未找到 Antigravity CLI (' + command + ')，请先安装官方 agy CLI。'), {
          statusCode: 503,
          errorCode: 'AGY_NOT_FOUND',
        })
      : err;
  },
  requestError(error) {
    const message = String(error.message ?? 'ACP 请求失败');
    const auth = error.code === -32000 || /authentication required|not logged in/i.test(message);
    return Object.assign(new Error(auth ? 'Antigravity CLI 尚未登录，请先运行 agy acp --login。' : message), {
      statusCode: auth ? 401 : 502,
      errorCode: auth ? 'AUTH_REQUIRED' : 'ACP_' + error.code,
    });
  },
  system: (text) => (text ? { _meta: { antigravity: { systemPrompt: { append: text } } } } : {}),
  models: extractModelsFromSession,
  configure,
  usage: (update) => normalizeUsage(update?._meta?.antigravity?.turnUsage ?? update?.usage),
};
