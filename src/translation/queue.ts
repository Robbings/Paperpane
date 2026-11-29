import { retryPolicy } from './errors';

export function waitForRetry(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export interface QueuePacingSnapshot {
  effectiveInterval: number;
  effectiveConcurrency: number;
}

/** One task owns dispatch, AIMD pacing and recovery. Workers cannot retry behind the scheduler. */
export async function runTranslationQueue<T>(
  items: readonly T[],
  options: {
    concurrency: number;
    initialConcurrency?: number;
    signal: AbortSignal;
    execute: (item: T, attempt: number, signal: AbortSignal, pacing: QueuePacingSnapshot) => Promise<void>;
    onRetry: (item: T, attempt: number, delay: number, error: string) => Promise<void>;
    split?: (item: T) => T[];
    /** Decompose an exhausted item into independent jobs, each with its own retry budget. */
    fallback?: (item: T) => T[];
    onContentExhausted: (item: T, error: string) => Promise<void>;
    maxRetries?: number;
    baseDelay?: number;
    contentRetryDelay?: number;
    minInterval?: number;
    initialInterval?: number;
    maxRecoveryProbes?: number;
    rateLimitDelay?: number;
  },
): Promise<{ errors: string[] }> {
  type Job = {
    item: T;
    attempt: number;
    contentRetries: number;
    serviceRetry?: boolean;
    readyAt: number;
  };
  const pending: Job[] = items.map((item) => ({ item, attempt: 0, contentRetries: 0, readyAt: 0 }));
  const stop = new AbortController(),
    signal = AbortSignal.any([options.signal, stop.signal]);
  const active = new Set<Promise<void>>(),
    errors: string[] = [];

  const maxConcurrency = Math.max(1, Math.min(12, Math.floor(options.concurrency) || 1));
  let effectiveConcurrency = Math.max(
    1,
    Math.min(maxConcurrency, Math.floor(options.initialConcurrency ?? maxConcurrency) || 1),
  );
  const baseDelay = options.baseDelay ?? 5000;
  const contentDelay = options.contentRetryDelay ?? Math.min(baseDelay, 600);
  const minInterval = Math.max(0, Math.floor(options.minInterval ?? 750));
  let effectiveInterval = Math.max(minInterval, Math.floor(options.initialInterval ?? minInterval));

  const retryBudget = Math.max(8, Math.min(24, Math.ceil(items.length * 0.3)));
  let nextDispatch = 0,
    cooldownUntil = 0,
    recovering = false,
    recoveryProbes = 0,
    serviceRetries = 0,
    consecutiveSuccesses = 0;

  const halt = (message: string) => {
    errors.push(message);
    stop.abort(new DOMException('任务已停止发送新请求', 'AbortError'));
  };

  const launch = (job: Job, probe: boolean) => {
    if (job.serviceRetry && ++serviceRetries > retryBudget) {
      halt('本次任务已达到自动重试总上限，已保留译文。请检查接口后继续。');
      return;
    }
    const snapshot: QueuePacingSnapshot = {
      effectiveInterval,
      effectiveConcurrency,
    };
    nextDispatch = Date.now() + effectiveInterval;
    const work = (async () => {
      try {
        await options.execute(job.item, job.attempt, signal, snapshot);
        if (probe) {
          recovering = false;
          recoveryProbes = 0;
          cooldownUntil = 0;
          consecutiveSuccesses = 1;
        } else if (!recovering) {
          consecutiveSuccesses++;
          // Additive increase: gently restore/increase speed & concurrency after sustained clean batches.
          if (consecutiveSuccesses >= 3) {
            consecutiveSuccesses = 0;
            if (effectiveConcurrency < maxConcurrency) effectiveConcurrency++;
            if (effectiveInterval > minInterval) {
              effectiveInterval = Math.max(minInterval, Math.floor(effectiveInterval * 0.8));
            }
          }
        }
      } catch (error) {
        if (signal.aborted) return;
        const policy = retryPolicy(error);
        if (policy.fatal || !policy.retryable) {
          halt(policy.message);
          return;
        }
        if (policy.recovery === 'service') {
          consecutiveSuccesses = 0;
          // Failures already in flight form ONE outage wave, not several recovery attempts.
          const rateLimited = policy.diagnostics?.category === 'rate-limit';
          // Multiplicative decrease once per 429 outage wave/probe; 5xx/network errors do not slash quota limits.
          if (rateLimited && (!recovering || probe)) {
            effectiveConcurrency = Math.max(1, Math.floor(effectiveConcurrency / 2));
            effectiveInterval = Math.min(60_000, Math.max(minInterval, Math.ceil(effectiveInterval * 1.8) || 1000));
          }
          if (!recovering) {
            recovering = true;
            recoveryProbes = 0;
          }
          if (probe) recoveryProbes++;
          if (recoveryProbes >= (options.maxRecoveryProbes ?? 3)) {
            halt(`${policy.message} 接口连续恢复失败，已停止整项任务的新请求；已收到的译文保留，可稍后继续。`);
            return;
          }
          let delay: number;
          if (rateLimited && policy.retryAfterMs > 0) {
            // Respect explicit Retry-After from the provider instead of forcing a 60s freeze.
            const baseWait = Math.max(1000, policy.retryAfterMs);
            const jitter = Math.floor(Math.random() * Math.max(1, Math.min(2000, baseWait * 0.1)));
            delay = Math.min(300_000, baseWait + jitter);
          } else {
            const recoveryDelay = rateLimited ? (options.rateLimitDelay ?? 20_000) : baseDelay;
            const jitter = Math.floor(Math.random() * Math.max(1, recoveryDelay * 0.1));
            delay = Math.max(
              policy.retryAfterMs,
              Math.min(rateLimited ? 300_000 : 60_000, recoveryDelay * 2 ** recoveryProbes) + jitter,
            );
          }
          cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
          pending.unshift({ ...job, serviceRetry: true, attempt: job.attempt + 1, readyAt: cooldownUntil });
          await options.onRetry(
            job.item,
            recoveryProbes + 1,
            delay,
            `${policy.message} 整个任务冷却后仅发送一个恢复请求。${rateLimited ? `恢复后并发 ${effectiveConcurrency}、间隔至少 ${Math.ceil(effectiveInterval / 1000)} 秒。` : ''}`,
          );
        } else {
          // Content / format / length failure: isolate to this batch without slowing down the provider.
          const exhausted = job.contentRetries >= (options.maxRetries ?? 2);
          const parts = exhausted
            ? options.fallback?.(job.item) ?? []
            : options.split?.(job.item) ?? [job.item];
          if (exhausted && !parts.length) {
            await options.onContentExhausted(job.item, policy.message);
            return;
          }
          const delay = Math.max(policy.retryAfterMs, contentDelay * 2 ** job.contentRetries);
          pending.push(
            ...parts.map((item) => ({
              item,
              attempt: job.attempt + 1,
              contentRetries: exhausted ? 0 : job.contentRetries + 1,
              readyAt: Date.now() + delay,
            })),
          );
        }
      }
    })().catch((error) => {
      if (!signal.aborted) halt(retryPolicy(error).message);
    });
    active.add(work);
    void work.finally(() => active.delete(work));
  };

  try {
    while (!signal.aborted && (pending.length || active.size)) {
      const now = Date.now();
      // Drain old in-flight requests before the single recovery probe. No new chunks during outage.
      const canDispatch =
        pending.length &&
        active.size < effectiveConcurrency &&
        (!recovering || active.size === 0) &&
        now >= nextDispatch &&
        now >= cooldownUntil;
      const index = canDispatch ? pending.findIndex((job) => job.readyAt <= now) : -1;
      if (index >= 0) {
        launch(pending.splice(index, 1)[0]!, recovering);
        continue;
      }
      if (!pending.length || active.size >= effectiveConcurrency || (recovering && active.size > 0)) {
        await Promise.race(active);
        continue;
      }
      const earliest = Math.max(nextDispatch, cooldownUntil, Math.min(...pending.map((job) => job.readyAt)));
      // Cancel the unused timer when an in-flight completion wakes the scheduler.
      const timerAbort = new AbortController();
      try {
        await Promise.race([
          ...active,
          waitForRetry(Math.max(1, earliest - Date.now()), AbortSignal.any([signal, timerAbort.signal])),
        ]);
      } finally {
        timerAbort.abort();
      }
    }
  } catch (error) {
    if (!signal.aborted) halt(retryPolicy(error).message);
  }
  await Promise.allSettled(active);
  return { errors };
}
