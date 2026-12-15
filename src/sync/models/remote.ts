import { responseBytes } from '../engine';
import { DavError, WebDavClient } from '../webdav-client';
import { sha256 } from '@/transfer/backup';

const DIR = 'paperpane/model-config';
const FILE = DIR + '/config.bin';
const LOCK = DIR + '/write.lock';
const MAX = 4 * 1024 * 1024;
const bytes = (text: string) => new TextEncoder().encode(text);
export const digest = (text: string) => sha256(bytes(text));
export const changed = () => new Error('配置已更新，请重新查看');
const unsupported = () => new Error('此 WebDAV 不支持安全写入模型配置');

export class ModelRemote {
  constructor(private client: WebDavClient, private signal: AbortSignal) {}
  private async read(path: string, limit: number, signal = this.signal) {
    try {
      const response = await this.client.download(path, signal);
      const data = await responseBytes(response, limit, signal);
      return { text: new TextDecoder().decode(data), etag: response.headers.get('ETag') };
    } catch (e) {
      if (e instanceof DavError && e.status === 404) return;
      throw e;
    }
  }
  async current() { return (await this.read(FILE, MAX))?.text; }

  // Verify Overwrite:F on disposable objects before trusting it with user data.
  // Some DAV bridges silently accept both conditional PUT and repeated MKCOL.
  private async canMove(temp: string, token: string) {
    const probe = temp + '.probe';
    const { client, signal } = this;
    await client.put(temp, token, null, signal);
    try {
      await client.put(probe, 'test', null, signal);
      try { await client.move(probe, temp, false, signal); }
      catch (error) {
        if (error instanceof DavError && error.status === 412) return (await this.read(temp, 512))?.text === token;
        if (!(error instanceof DavError && [405, 501].includes(error.status))) throw error;
      }
      return false;
    } finally { await client.remove(probe).catch(() => {}); }
  }

  /** One active model snapshot. Changing/resetting the password replaces
   * it, leaving no chain of previous keys or model versions in the DAV tree. */
  async replace(expected: string | undefined, text: string, check: () => Promise<void>) {
    if (bytes(text).length > MAX) throw new Error('模型配置过大');
    const { client, signal } = this;
    await check();
    await client.mkdir('paperpane', signal);
    await client.mkdir(DIR, signal);
    const id = crypto.randomUUID();
    const temp = DIR + '/' + id + '.tmp';
    const token = JSON.stringify({ id, time: Date.now() });
    let owned = false;
    try {
      if (await this.canMove(temp, token)) {
        // Check ownership again just before publishing. A crashed writer may
        // leave a lease; only an expired lease may be reclaimed.
        const previous = (await this.read(LOCK, 512))?.text;
        if (previous) {
          let time: number;
          try { time = JSON.parse(previous).time; } catch { throw changed(); }
          if (!Number.isFinite(time) || Date.now() - time < 600_000) throw new Error('其他设备正在更新配置，请稍后重试');
          if ((await this.read(LOCK, 512))?.text !== previous) throw changed();
          await client.remove(LOCK, signal);
        }
        await client.move(temp, LOCK, false, signal);
        owned = true;
        if (await this.current() !== expected) throw changed();
        await client.put(temp, text, null, signal);
        if ((await this.read(temp, MAX))?.text !== text || (await this.read(LOCK, 512))?.text !== token) throw changed();
        if (await this.current() !== expected) throw changed();
        await check();
        await client.move(temp, FILE, expected !== undefined, signal);
      } else {
        // Fallback only for services that actually reject stale writes.
        if (!(await client.probe(signal, true)).conditional) throw unsupported();
        const before = await this.read(FILE, MAX);
        if (before?.text !== expected) throw changed();
        if (before && (!before.etag || before.etag.startsWith('W/'))) throw unsupported();
        await check();
        await client.put(FILE, text, before?.etag ?? null, signal);
      }
      if (await this.current() !== text) throw changed();
    } finally {
      const cleanup = AbortSignal.timeout(6000);
      await client.remove(temp, cleanup).catch(() => {});
      if (owned && (await this.read(LOCK, 512, cleanup).catch(() => undefined))?.text === token)
        await client.remove(LOCK, cleanup).catch(() => {});
    }
  }
}
