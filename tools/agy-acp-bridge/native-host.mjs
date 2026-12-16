#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { createAcpEngine } from './acp-engine.mjs';

const MAX_INCOMING_BYTES = 64 * 1024 * 1024;
const MAX_DELTA_CHARS = 120_000; // Keep every outgoing frame well under Chrome's 1 MB limit.

export function encodeNativeMessage(payload) {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(json.length, 0);
  return Buffer.concat([header, json]);
}

export function attachNativeHost({ input, output, engine, onEnd }) {
  const activeControllers = new Map();
  let buf = Buffer.alloc(0);
  let closed = false;

  const send = (payload) => {
    if (closed || output.destroyed || !output.writable) return;
    output.write(encodeNativeMessage(payload));
  };

  const sendDeltaChunked = (id, text) => {
    for (let offset = 0; offset < text.length; offset += MAX_DELTA_CHARS) {
      send({ id, type: 'delta', text: text.slice(offset, offset + MAX_DELTA_CHARS) });
    }
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const id = msg.id;

    if (msg.type === 'health') {
      send({ id, type: 'health_result', data: engine.health() });
      return;
    }

    if (msg.type === 'models') {
      try {
        const data = await engine.discoverModels();
        send({ id, type: 'models_result', data });
      } catch (err) {
        send({
          id,
          type: 'error',
          code: err?.errorCode ?? 'ACP_ERROR',
          message: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (msg.type === 'cancel') {
      const controller = id ? activeControllers.get(id) : undefined;
      if (controller) controller.abort();
      if (typeof msg.sessionId === 'string') engine.cancel(msg.sessionId);
      return;
    }

    if (msg.type === 'turn') {
      const payload = msg.payload ?? {};
      const controller = new AbortController();
      if (id !== undefined) activeControllers.set(id, controller);
      try {
        const result = await engine.runTurn({
          sessionId: payload.sessionId,
          modelId: payload.modelId,
          reasoning: payload.reasoning,
          stateless: payload.stateless === true,
          system: payload.system,
          messages: payload.messages,
          signal: controller.signal,
          onDelta: (text) => sendDeltaChunked(id, text),
          onUsage: (usage) => send({ id, type: 'usage', usage }),
        });
        if (!controller.signal.aborted) {
          send({ id, type: 'done', stopReason: result.stopReason, usage: result.usage });
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          send({
            id,
            type: 'error',
            code: err?.errorCode ?? 'ACP_ERROR',
            message: err instanceof Error ? err.message : String(err),
          });
        }
      } finally {
        if (id !== undefined && activeControllers.get(id) === controller) {
          activeControllers.delete(id);
        }
      }
      return;
    }

    send({ id, type: 'error', code: 'UNKNOWN_TYPE', message: `未知消息类型: ${String(msg.type)}` });
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    for (const controller of activeControllers.values()) controller.abort();
    activeControllers.clear();
    engine.dispose();
    onEnd?.();
  };

  input.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 4) {
      const length = buf.readUInt32LE(0);
      if (length === 0 || length > MAX_INCOMING_BYTES) {
        cleanup();
        return;
      }
      if (buf.length < 4 + length) return;
      const slice = buf.subarray(4, 4 + length);
      buf = buf.subarray(4 + length);
      let msg;
      try {
        msg = JSON.parse(slice.toString('utf8'));
      } catch {
        continue;
      }
      void handleMessage(msg);
    }
  });

  input.on('end', cleanup);
  input.on('close', cleanup);
  input.on('error', cleanup);

  return { cleanup };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const engine = createAcpEngine();
  const host = attachNativeHost({
    input: process.stdin,
    output: process.stdout,
    engine,
    onEnd: () => process.exit(0),
  });
  process.on('SIGINT', () => {
    host.cleanup();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    host.cleanup();
    process.exit(0);
  });
}
