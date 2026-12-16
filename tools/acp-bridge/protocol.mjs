import readline from 'node:readline';
import { spawn } from 'node:child_process';
const PROTOCOL_VERSION = 1;

function pickRejectPermissionOutcome(params) {
  const options = Array.isArray(params?.options) ? params.options : [];
  const preferred =
    options.find((o) => o?.kind === 'reject_always') ?? options.find((o) => o?.kind === 'reject_once');
  if (preferred?.optionId) {
    return { outcome: { outcome: 'selected', optionId: preferred.optionId } };
  }
  return { outcome: { outcome: 'cancelled' } };
}

export class AcpClient {
  constructor({ command, args, cwd, env, agent, onExit }) {
    this.agent = agent;
    this.onExit = onExit;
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
        this.onExit();
      } else return;
      for (const [, entry] of this.pending) {
        entry.reject(reason);
      }
      this.pending.clear();
    };

    child.stdin.on('error', failAll);
    child.on('error', (err) => {
      failAll(this.agent.startError(err, this.command));
    });

    child.on('exit', (code, sig) => {
      const msg = stderrTail.trim()
        ? `ACP 进程已退出 (code=${code ?? sig}): ${stderrTail.trim().split('\n').at(-1)}`
        : `ACP 进程已退出 (code=${code ?? sig})`;
      failAll(Object.assign(new Error(msg), { statusCode: 503, errorCode: 'ACP_EXITED' }));
    });

    this.rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      if (this.child === child) this._handleLine(line);
    });

    const result = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: {},
      clientInfo: { name: 'Paperpane', version: '0.1.5' },
    }).catch((error) => {
      if (this.child === child) {
        failAll(error);
        child.kill();
      }
      throw error;
    });
    this.agentInfo = result?.agentInfo ?? null;
    this.agentCapabilities = result?.agentCapabilities ?? null;
    return result;
  }

  _send(message) {
    if (!this.child || !this.child.stdin.writable) {
      throw Object.assign(new Error('ACP 子进程未就绪。'), {
        statusCode: 503,
        errorCode: 'ACP_NOT_READY',
      });
    }
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  request(method, params, signal) {
    signal?.throwIfAborted();
    const id = this.nextId++;
    let abort;
    let timer;
    return new Promise((resolve, reject) => {
      // Streaming turns use the browser's shared idle deadline. Bound control RPCs separately.
      if (method !== 'session/prompt') {
        timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error('本机 Agent 请求超时 (' + method + ')'));
        }, 30_000);
        timer.unref();
      }
      if (signal) {
        abort = () => {
          this.pending.delete(id);
          reject(signal.reason);
        };
        signal.addEventListener('abort', abort, { once: true });
      }
      this.pending.set(id, { resolve, reject, method });
      try {
        this._send({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    }).finally(() => {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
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
        pending.reject(this.agent.requestError(msg.error));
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
    for (const request of this.pending.values()) request.reject(new Error('ACP bridge closed.'));
    this.pending.clear();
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
