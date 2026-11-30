import { waitForRetry } from "@/translation/queue";
import type { Connection } from "./connection";

export interface ModelSlotOptions {
  /** Minimum cross-tab spacing (ms) between request starts on the same endpoint. */
  minIntervalMs?: number;
  /** Estimated total tokens for this request, checked against `tpmLimit` when present. */
  estimatedTokens?: number;
  /** Optional cross-tab tokens-per-minute ceiling for strict providers. */
  tpmLimit?: number;
}

const storage = () => {
  try {
    return typeof localStorage !== "undefined" ? localStorage : undefined;
  } catch {
    return undefined;
  }
};

function readNumber(key: string): number {
  return Number(storage()?.getItem(key)) || 0;
}

function writeNumber(key: string, value: number) {
  storage()?.setItem(key, String(value));
}

type TokenBucket = [sec: number, tokens: number];

function readBuckets(endpoint: string, nowSec: number): TokenBucket[] {
  const raw = storage()?.getItem("paperpane-model-tpm:" + endpoint);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is TokenBucket =>
        Array.isArray(entry) &&
        typeof entry[0] === "number" &&
        typeof entry[1] === "number" &&
        entry[0] > nowSec - 60 &&
        entry[0] <= nowSec + 1,
    );
  } catch {
    return [];
  }
}

function writeBuckets(endpoint: string, buckets: TokenBucket[]) {
  const s = storage();
  if (!s) return;
  if (!buckets.length) s.removeItem("paperpane-model-tpm:" + endpoint);
  else s.setItem("paperpane-model-tpm:" + endpoint, JSON.stringify(buckets.slice(-64)));
}

export function recordModelTokens(endpoint: string, tokens: number) {
  if (!Number.isFinite(tokens) || tokens === 0) return;
  const nowSec = Math.floor(Date.now() / 1000);
  const buckets = readBuckets(endpoint, nowSec);
  const current = buckets.find((b) => b[0] === nowSec);
  if (current) current[1] = Math.max(0, current[1] + Math.round(tokens));
  else if (tokens > 0) buckets.push([nowSec, Math.round(tokens)]);
  writeBuckets(endpoint, buckets.filter((b) => b[1] > 0));
}

function tpmWaitMs(endpoint: string, needed: number, tpmLimit: number): number {
  const now = Date.now(),
    nowSec = Math.floor(now / 1000);
  const buckets = readBuckets(endpoint, nowSec);
  const used = buckets.reduce((sum, [, count]) => sum + count, 0);
  if (used === 0 || used + needed <= tpmLimit) return 0;
  buckets.sort((a, b) => a[0] - b[0]);
  let remaining = used;
  for (const [sec, count] of buckets) {
    remaining -= count;
    if (remaining + needed <= tpmLimit) {
      return Math.max(100, (sec + 60) * 1000 - now + 50);
    }
  }
  return 1000;
}

/** Reserve cross-tab dispatch spacing & token budget atomically across windows when Web Locks exist. */
async function acquireDispatchGate(
  endpoint: string,
  signal: AbortSignal,
  options?: ModelSlotOptions,
): Promise<void> {
  const interval = Math.max(0, Math.floor(options?.minIntervalMs ?? 0));
  const tokens = Math.max(0, Math.floor(options?.estimatedTokens ?? 0));
  const tpmLimit = options?.tpmLimit && options.tpmLimit > 0 ? options.tpmLimit : 0;
  if (!interval && (!tokens || !tpmLimit)) return;
  const gateTask = async () => {
    while (true) {
      signal.throwIfAborted();
      const until = readNumber("paperpane-model-cooldown:" + endpoint);
      if (until > Date.now()) {
        await waitForRetry(until - Date.now(), signal);
        continue;
      }
      if (interval > 0) {
        const nextAllowed = readNumber("paperpane-model-pace:" + endpoint);
        const wait = nextAllowed - Date.now();
        if (wait > 0) {
          await waitForRetry(wait, signal);
          continue;
        }
      }
      if (tokens > 0 && tpmLimit > 0) {
        const wait = tpmWaitMs(endpoint, tokens, tpmLimit);
        if (wait > 0) {
          await waitForRetry(wait, signal);
          continue;
        }
      }
      if (interval > 0) writeNumber("paperpane-model-pace:" + endpoint, Date.now() + interval);
      if (tokens > 0 && tpmLimit > 0) recordModelTokens(endpoint, tokens);
      return;
    }
  };
  if (typeof navigator !== "undefined" && navigator.locks) {
    await navigator.locks.request(`paperpane-model-gate:${endpoint}`, { signal }, gateTask);
  } else {
    await gateTask();
  }
}

/** Cross-tab slots and shared cooldown: translation and research use the same lanes. */
export async function modelSlot<T>(
  connection: Connection,
  signal: AbortSignal,
  run: () => Promise<T>,
  options?: ModelSlotOptions,
): Promise<T> {
  const endpoint = connection.endpoint.baseUrl,
    limit = Math.max(1, Math.min(12, connection.view.runtime.concurrency));
  while (true) {
    signal.throwIfAborted();
    const until = readNumber("paperpane-model-cooldown:" + endpoint);
    if (until > Date.now()) {
      await waitForRetry(until - Date.now(), signal);
      continue;
    }
    if (typeof navigator === "undefined" || !navigator.locks) {
      await acquireDispatchGate(endpoint, signal, options);
      return await run();
    }
    for (let i = 0; i < limit; i++) {
      const result = await navigator.locks.request(
        `paperpane-model:${endpoint}:${i}`,
        { ifAvailable: true },
        async (lock) => {
          if (!lock) return null;
          signal.throwIfAborted();
          await acquireDispatchGate(endpoint, signal, options);
          return { value: await run() };
        },
      );
      if (result) return result.value;
    }
    await waitForRetry(100, signal);
  }
}

export function coolModel(endpoint: string, ms: number) {
  const key = "paperpane-model-cooldown:" + endpoint;
  writeNumber(key, Math.max(readNumber(key), Date.now() + ms));
}
