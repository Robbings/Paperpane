import crypto from 'node:crypto';
const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_CACHED_SESSIONS = 20;
function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function parseDataUrl(dataUrl) {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1], data: match[2] };
}

function digest(messages) {
  return sha256(JSON.stringify(messages.map(({ role, text, images }) => [role, text, images ?? []])));
}

export function promptBlocks(messages) {
  const blocks = [];
  for (const [i, msg] of messages.entries()) {
    const history = i < messages.length - 1;
    const prefix = history
      ? msg.role === 'assistant'
        ? 'Assistant: '
        : 'User: '
      : i
        ? 'Latest user question: '
        : '';
    if (msg.text || prefix) blocks.push({ type: 'text', text: prefix + (msg.text ?? '') });
    for (const img of msg.images ?? []) {
      const parsed = parseDataUrl(img);
      if (!parsed) throw new Error('图片附件格式无效');
      blocks.push({ type: 'image', ...parsed });
    }
  }
  return blocks.length ? blocks : [{ type: 'text', text: ' ' }];
}

export class Sessions {
  entries = new Map();
  busy = new Set();

  constructor(close) {
    this.close = close;
    this.timer = setInterval(() => this.evict(), 60_000);
    this.timer.unref();
  }

  drop(key) {
    const entry = this.entries.get(key);
    if (entry) this.close(entry.acpSessionId);
    this.entries.delete(key);
  }

  evict() {
    for (const [key, entry] of this.entries) {
      if (
        !this.busy.has(key) &&
        (Date.now() - entry.lastUsedAt > SESSION_IDLE_MS || this.entries.size > MAX_CACHED_SESSIONS)
      )
        this.drop(key);
    }
  }

  // Reserve synchronously, including startup and session/new. Only completed turns are reusable.
  async turn({ sessionId, stateless, modelId, reasoning, system, messages }, work) {
    const key = stateless || !sessionId ? undefined : sessionId;
    if (key && this.busy.has(key))
      throw Object.assign(new Error('当前会话正在生成回答，请稍候或先停止。'), {
        statusCode: 409,
        errorCode: 'BUSY',
      });
    this.evict();
    const signature = sha256(JSON.stringify([system, modelId, reasoning]));
    const cached = this.entries.get(key);
    const reuse =
      cached &&
      cached.signature === signature &&
      messages.length === cached.count + 1 &&
      digest(messages.slice(0, -1)) === cached.digest;
    if (key) {
      this.busy.add(key);
      if (!reuse) this.drop(key);
      else this.entries.delete(key);
    }
    let entry = reuse ? cached : undefined;
    try {
      const result = await work(entry, (created) => {
        entry = created;
      });
      if (key && result.stopReason === 'end_turn' && result.text) {
        this.entries.set(key, {
          ...entry,
          signature,
          count: messages.length + 1,
          lastUsedAt: Date.now(),
          digest: digest([...messages, { role: 'assistant', text: result.text }]),
        });
        entry = undefined;
      }
      return { stopReason: result.stopReason, usage: result.usage };
    } finally {
      if (entry) this.close(entry.acpSessionId);
      if (key) this.busy.delete(key);
      this.evict();
    }
  }

  dispose() {
    clearInterval(this.timer);
    for (const key of this.entries.keys()) this.drop(key);
  }
}
