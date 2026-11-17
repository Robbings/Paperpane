import type { Connection } from '@/ai/connection';
import { inferProviderBrand } from '@/ai/model-capabilities';
import { llmTranslationSettings } from './settings';

export interface ProviderSchedulePolicy {
  /** Maximum concurrent in-flight requests allowed for this task. */
  concurrency: number;
  /** Starting concurrency before AIMD ramp-up. */
  initialConcurrency: number;
  /** Fastest dispatch interval (ms) allowed during AIMD ramp-up. */
  minInterval: number;
  /** Starting dispatch interval (ms) at task launch. */
  initialInterval: number;
  /** Optional cross-tab tokens-per-minute ceiling for strict rate-limited providers. */
  tpmLimit?: number;
}

export function estimateTranslationTokens(charCount: number): number {
  return Math.max(120, Math.ceil(charCount * 0.85) + 320);
}

/**
 * Computes conservative, provider-aware scheduling limits while strictly honoring
 * user-configured `concurrency` and `requestsPerMinute` ceilings.
 */
export function resolveProviderSchedule(connection: Connection): ProviderSchedulePolicy {
  const runtime = connection.view.runtime;
  const userConcurrency = Math.max(1, Math.min(12, Math.floor(runtime.concurrency) || 3));
  const settings = llmTranslationSettings(runtime);
  const explicitRpm =
    typeof runtime.translation?.requestsPerMinute === 'number' &&
    Number.isInteger(runtime.translation.requestsPerMinute) &&
    runtime.translation.requestsPerMinute >= 1
      ? settings.requestsPerMinute
      : undefined;

  const brand = inferProviderBrand(connection.endpoint.presetId, connection.endpoint.baseUrl);
  const modelId = connection.model.modelId.trim().toLowerCase();
  const isFreeModel = /(?:^|[:/-])free(?:$|[:/-])/i.test(modelId);

  if (explicitRpm !== undefined) {
    const interval = Math.ceil(60_000 / explicitRpm);
    const initialInterval =
      explicitRpm <= 20 ? interval : Math.max(interval, Math.min(3000, Math.ceil(interval * 1.5)));
    const tpmLimit = brand === 'groq' ? 12_000 : isFreeModel ? 30_000 : undefined;
    return {
      concurrency: isFreeModel ? Math.min(userConcurrency, 2) : userConcurrency,
      initialConcurrency: isFreeModel ? 1 : userConcurrency,
      minInterval: interval,
      initialInterval,
      tpmLimit,
    };
  }

  if (isFreeModel) {
    return {
      concurrency: Math.min(userConcurrency, 2),
      initialConcurrency: 1,
      minInterval: 3000, // max 20 RPM
      initialInterval: 6000, // start 10 RPM
      tpmLimit: 30_000,
    };
  }

  if (brand === 'groq') {
    return {
      concurrency: Math.min(userConcurrency, 2),
      initialConcurrency: 1,
      minInterval: 2150, // ~28 RPM
      initialInterval: 4000, // 15 RPM
      tpmLimit: 12_000,
    };
  }

  if (brand === 'moonshotai') {
    return {
      concurrency: userConcurrency,
      initialConcurrency: Math.min(userConcurrency, 2),
      minInterval: 2000, // 30 RPM
      initialInterval: 4000, // 15 RPM
      tpmLimit: 64_000,
    };
  }

  if (brand && ['deepseek', 'openai', 'alibaba', 'volcengine', 'xai'].includes(brand)) {
    return {
      concurrency: userConcurrency,
      initialConcurrency: userConcurrency,
      minInterval: 1000, // up to 60 RPM after sustained clean batches
      initialInterval: 2000, // start at 30 RPM (down from 6000ms / 10 RPM)
    };
  }

  // Unknown / custom relays, OpenRouter, SiliconFlow, Zhipu, Mistral, StepFun:
  // start conservatively and step up gently on consecutive clean completions.
  return {
    concurrency: userConcurrency,
    initialConcurrency: Math.min(userConcurrency, 2),
    minInterval: 1500, // up to 40 RPM
    initialInterval: 3000, // start at 20 RPM
  };
}
