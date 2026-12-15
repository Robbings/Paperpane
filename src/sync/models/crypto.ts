const utf8 = new TextEncoder();
export const invalid = () => new Error('密码不正确或云端配置已损坏');
export type Derive = (password: string, salt: Uint8Array, signal: AbortSignal) => Promise<Uint8Array>;

export const derive: Derive = (password, salt, signal) => new Promise((resolve, reject) => {
  signal.throwIfAborted();
  const worker = new Worker('/model-password.js', { type: 'module' });
  const finish = () => { worker.terminate(); signal.removeEventListener('abort', abort); };
  const abort = () => { finish(); reject(signal.reason); };
  const fail = () => { finish(); reject(new Error('无法处理配置密码，请重试')); };
  worker.onerror = fail;
  worker.onmessage = ({ data }) => {
    if (!(data instanceof Uint8Array) || data.length !== 32) return fail();
    finish();
    resolve(data);
  };
  signal.addEventListener('abort', abort, { once: true });
  worker.postMessage({ password, salt });
});

function b64(bytes: Uint8Array) {
  let value = '';
  for (let i = 0; i < bytes.length; i += 8192) value += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(value);
}
function binary(value: string, length?: number) {
  if (typeof value !== 'string') throw invalid();
  const bytes = Uint8Array.from(atob(value), c => c.charCodeAt(0));
  if (length && bytes.length !== length) throw invalid();
  return bytes;
}
const random = (size: number) => crypto.getRandomValues(new Uint8Array(size));
const aes = (bytes: Uint8Array) => crypto.subtle.importKey('raw', new Uint8Array(bytes), 'AES-GCM', false, ['encrypt', 'decrypt']);

interface Box { iv: string; data: string }
export interface Header { version: 1; id: string; salt: string; wrapped: Box }
export interface Envelope extends Header { sequence: number; payload: Box }
export interface Plain { version: 1; mode: 'plain'; id: string; sequence: number; payload: unknown }

// Plaintext is a separate format. A failed decryption never falls back to it.
export function isPlain(text: string) {
  try { return JSON.parse(text)?.mode === 'plain'; } catch { return false; }
}
export function parsePlain(text: string): Plain {
  const { version, mode, id, sequence, payload } = JSON.parse(text);
  if (version !== 1 || mode !== 'plain' || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
      !Number.isSafeInteger(sequence) || sequence < 1 || payload === undefined) throw new Error('云端明文配置无效');
  return { version, mode, id, sequence, payload };
}
export const plaintext = (id: string, sequence: number, payload: unknown) =>
  JSON.stringify({ version: 1, mode: 'plain', id, sequence, payload } satisfies Plain);
const context = (header: Header, sequence?: number) =>
  utf8.encode(JSON.stringify(['paperpane-models', 1, header.id, header.salt, sequence ?? 'wrap',
    ...(sequence ? [header.wrapped.iv, header.wrapped.data] : [])]));
async function encrypt(key: CryptoKey, bytes: Uint8Array, additionalData: Uint8Array<ArrayBuffer>): Promise<Box> {
  const iv = random(12);
  const result = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, key, new Uint8Array(bytes));
  return { iv: b64(iv), data: b64(new Uint8Array(result)) };
}
async function decrypt(key: CryptoKey, box: Box, additionalData: Uint8Array<ArrayBuffer>) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: binary(box.iv, 12), additionalData }, key, binary(box.data)));
  } catch { throw invalid(); }
}

export function parseEnvelope(text: string): Envelope {
  try {
    const { version, id, salt, wrapped, sequence, payload, mode } = JSON.parse(text);
    if (mode !== undefined || version !== 1 || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
      !Number.isSafeInteger(sequence) || sequence < 1 || typeof payload?.data !== 'string') throw invalid();
    binary(salt, 16); binary(wrapped.data, 48); binary(wrapped.iv, 12); binary(payload.iv, 12);
    return { version, id, salt, wrapped, sequence, payload };
  } catch { throw invalid(); }
}

export const sessionKey = (encoded: string) => aes(binary(encoded, 32));

export async function passwordKey(password: string, signal: AbortSignal, kdf: Derive, existing?: Header) {
  const salt = existing ? binary(existing.salt, 16) : random(16);
  const secret = await kdf(password, salt, signal);
  try {
    const kek = await aes(secret);
    const header: Header = existing ?? { version: 1, id: crypto.randomUUID(), salt: b64(salt), wrapped: { iv: '', data: '' } };
    const raw = existing ? await decrypt(kek, existing.wrapped, context(existing)) : random(32);
    try {
      if (!existing) header.wrapped = await encrypt(kek, raw, context(header));
      return { header, key: await aes(raw), session: b64(raw) };
    } finally { raw.fill(0); }
  } finally { secret.fill(0); }
}

export async function seal(header: Header, key: CryptoKey, sequence: number, value: unknown) {
  const { version, id, salt, wrapped } = header;
  const payload = await encrypt(key, utf8.encode(JSON.stringify(value)), context(header, sequence));
  return JSON.stringify({ version, id, salt, wrapped, sequence, payload });
}
export async function unseal(envelope: Envelope, key: CryptoKey) {
  const bytes = await decrypt(key, envelope.payload, context(envelope, envelope.sequence));
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw invalid(); }
  finally { bytes.fill(0); }
}
