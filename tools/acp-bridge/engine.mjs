import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AcpClient } from './protocol.mjs';
import { Sessions, promptBlocks } from './sessions.mjs';
import { antigravity } from './agents/antigravity.mjs';

export function createAcpEngine(options = {}) {
  const agent = options.agent ?? antigravity;
  const agyCommand = options.command ?? agent.command(options.agyPath);
  const agyArgs = options.args ?? agent.args(options.includeDefaults);
  const sandboxCwd = options.cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'paperpane-acp-cwd-'));
  const ownsCwd = !options.cwd;

  const client = new AcpClient({
    command: agyCommand,
    args: agyArgs,
    cwd: sandboxCwd,
    env: options.env,
    agent,
    onExit() {
      sessions.entries.clear();
    },
  });
  const sessions = new Sessions((sessionId) => {
    client.request('session/close', { sessionId }).catch(() => {});
  });
  const discoverModels = async () => {
    await client.ensureStarted();
    const created = await client.request('session/new', {
      cwd: sandboxCwd,
      mcpServers: [],
    });
    const data = agent.models(created, client.agentCapabilities);
    if (created?.sessionId) {
      client.request('session/close', { sessionId: created.sessionId }).catch(() => {});
    }
    return data;
  };

  const runTurn = async ({
    sessionId,
    modelId: rawModelId,
    reasoning,
    stateless = false,
    system = '',
    messages,
    onDelta,
    onUsage,
    signal,
  }) => {
    const modelId = rawModelId?.trim();
    if (!modelId || !Array.isArray(messages) || !messages.length) {
      throw Object.assign(new Error('请选择模型并填写消息。'), {
        statusCode: 400,
        errorCode: 'INVALID_INPUT',
      });
    }
    signal?.throwIfAborted();
    await client.ensureStarted();
    signal?.throwIfAborted();
    return sessions.turn(
      { sessionId, stateless, modelId, reasoning, system, messages },
      async (entry, track) => {
        const blocks = promptBlocks(entry ? messages.slice(-1) : messages);
        if (!entry) {
          const created = await client.request('session/new', {
            cwd: sandboxCwd,
            mcpServers: [],
            ...agent.system(system),
          });
          if (!created?.sessionId) throw new Error('ACP 未返回会话标识。');
          entry = {
            acpSessionId: created.sessionId,
            currentModelId: created.models?.currentModelId,
            configOptions: created.configOptions ?? [],
            availableModels: created.models?.availableModels ?? [],
          };
          track(entry);
        }
        signal?.throwIfAborted();
        await agent.configure(client, entry, modelId, reasoning, signal);
        signal?.throwIfAborted();
        const sid = entry.acpSessionId;
        let streamedText = '';
        let latestUsage;
        const onAbort = () => client.notify('session/cancel', { sessionId: sid });
        signal?.addEventListener('abort', onAbort, { once: true });
        const unsubscribe = client.subscribeSession(sid, (update) => {
          if (!update || signal?.aborted) return;
          if (
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content?.type === 'text' &&
            typeof update.content.text === 'string' &&
            update.content.text
          ) {
            streamedText += update.content.text;
            onDelta?.(update.content.text);
          } else if (update.sessionUpdate === 'usage_update') {
            if (Number.isSafeInteger(update.size) && update.size > 0) entry.contextWindow = update.size;
            latestUsage = { ...latestUsage, ...agent.usage(update), contextWindow: entry.contextWindow };
            onUsage?.(latestUsage);
          }
        });
        try {
          const result = await client.request('session/prompt', { sessionId: sid, prompt: blocks }, signal);
          signal?.throwIfAborted();
          return {
            stopReason: result?.stopReason ?? 'end_turn',
            text: streamedText,
            usage: { ...latestUsage, ...agent.usage(result), contextWindow: entry.contextWindow },
          };
        } finally {
          unsubscribe();
          signal?.removeEventListener('abort', onAbort);
        }
      },
    );
  };

  const health = () => ({
    ok: true,
    protocol: agent.protocol,
    agentInfo: client.agentInfo,
    sessions: sessions.entries.size,
  });

  const dispose = () => {
    sessions.dispose();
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
    dispose,
  };
}
