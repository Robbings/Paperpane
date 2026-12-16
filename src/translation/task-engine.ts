import type {
  ExtractedPaper,
  TranslationRun,
  TranslationSentence,
  SentenceTranslation,
} from '@/contracts/translation';
import {
  requestBudget,
  translationOutputLimit,
  translationReasoningPlan,
} from '@/ai/model-capabilities';
import type { ResolvedEngine } from './resolve';
import { savedEngineKey } from './resolve';
import { createLlmEngine, customTranslationPrompt, PROMPT_VERSION } from './engines/llm';
import { createMachineEngine } from './engines/machine';
import { llmTranslationSettings } from './settings';
import { resolveProviderSchedule } from './scheduler-policy';
import { languageCode } from './machine';

export function prepareTranslation(
  resolved: ResolvedEngine,
  language: string,
  sourceLanguage?: string,
) {
  const common = { configRevision: resolved.revision, language, sourceLanguage };
  if (resolved.kind === 'machine') {
    const { key, api, provider, adapterVersion, settings } = resolved;
    languageCode(provider, language);
    if (sourceLanguage && sourceLanguage !== 'auto') languageCode(provider, sourceLanguage, true);
    const profile: TranslationRun['profile'] = {
      ...common,
      engine: { kind: 'machine', key, apiId: api.id, apiKind: api.kind, adapterVersion },
      modelId: api.id,
      modelName: api.kind,
      endpointId: api.id,
      endpointUrl: '',
      protocol: 'machine',
      promptVersion: adapterVersion,
    };
    const minInterval = Math.ceil(60_000 / settings.requestsPerMinute);
    return {
      engine: createMachineEngine(resolved),
      profile,
      concurrency: settings.concurrency,
      initialConcurrency: settings.concurrency,
      rpm: settings.requestsPerMinute,
      minInterval,
      initialInterval: minInterval,
      characters: Math.min(provider.maxCharacters, settings.maxCharacters),
      sentences: provider.maxTexts,
      maxContextCharacters: 0,
      overhead: 20,
      cacheProfile: undefined,
    };
  }

  const { connection: c, key } = resolved,
    runtime = c.view.runtime,
    settings = llmTranslationSettings(runtime),
    schedule = resolveProviderSchedule(c);

  const profile: TranslationRun['profile'] = {
    ...common,
    engine: { kind: 'llm', key },
    modelId: c.model.id,
    modelName: c.model.modelId,
    endpointId: c.endpoint.id,
    // A run is shared with other devices. The service address belongs
    // exclusively to model settings; the local cache uses a digest below.
    endpointUrl: '',
    protocol: c.endpoint.protocol,
    promptVersion: PROMPT_VERSION,
  };

  const { window: windowTokens, requested } = requestBudget(c);
  const translateRoute = c.view.features.find((f) => f.feature === 'translate');
  const plan = translationReasoningPlan(c.endpoint.protocol, c.model, {
    presetId: c.endpoint.presetId,
    baseUrl: c.endpoint.baseUrl,
    mode: settings.thinking,
    routeReasoning: translateRoute?.reasoning,
  });
  const outTokens = translationOutputLimit(
    c.model,
    requested,
    plan.reservesThinking,
    windowTokens,
  );
  const reasoningReserve = plan.reservesThinking
    ? Math.min(Math.floor(outTokens * 0.4), 1536)
    : 0;
  const usableOut = Math.max(128, outTokens - reasoningReserve);
  const systemReserve = 420;
  const usableIn = Math.max(160, windowTokens - outTokens - systemReserve);
  // A stand-alone sentence has no neighboring context or NDJSON overhead.
  // Use its own budget so a small batch setting does not chop up ordinary sentences.
  const maxSentenceCharacters = Math.floor(Math.min(usableIn * 1.45, usableOut * 2));

  // Respect both output token capacity (NDJSON + translated text) and input context window.
  const outputSafeChars = Math.max(200, Math.floor(usableOut * 1.1));
  const inputSafeChars = Math.max(200, Math.floor(usableIn * 1.45));
  const characters = Math.min(settings.batchCharacters, outputSafeChars, inputSafeChars);
  const sentences = Math.max(
    1,
    Math.min(settings.batchSentences, Math.floor(usableOut / 55) || 1),
  );
  const remainingInputTokens = Math.max(0, usableIn - Math.ceil(characters * 0.6));
  const maxContextCharacters =
    remainingInputTokens < 120
      ? 0
      : Math.min(8000, Math.floor(remainingInputTokens * 1.8));

  return {
    engine: createLlmEngine(c, {
      maxContextCharacters,
      maxSentenceCharacters,
      protectFormulas: settings.protectFormulas,
      tpmLimit: schedule.tpmLimit,
    }),
    profile,
    concurrency: schedule.concurrency,
    initialConcurrency: schedule.initialConcurrency,
    rpm: Math.max(1, Math.round(60_000 / schedule.minInterval)),
    minInterval: schedule.minInterval,
    initialInterval: schedule.initialInterval,
    tpmLimit: schedule.tpmLimit,
    characters,
    sentences,
    maxContextCharacters,
    overhead: 0,
    cacheProfile: JSON.stringify({
      endpoint: [c.endpoint.id, c.endpoint.baseUrl, c.endpoint.protocol, c.endpoint.presetId],
      model: c.model.modelId,
      prompt: [PROMPT_VERSION, customTranslationPrompt(c)],
      reasoning: plan.body,
      thinking: settings.thinking,
      outTokens,
      maxSentenceCharacters,
      protectFormulas: settings.protectFormulas,
    }),
  };
}

/**
 * Builds compact, non-redundant disambiguation context (paper title, current section heading,
 * and surrounding paragraph sentences not already included in `batch`), bounded by `maxChars`.
 */
export function createBatchContext(paper: ExtractedPaper, maxChars = 8000) {
  if (maxChars <= 0) return () => '';
  const all = paper.sentences;
  const title = all.find((s) => s.kind === 'heading' && s.anchor.pages[0]?.pageIndex === 0);
  const positions = new Map<string, number>();
  const paragraphs = new Map<string, number[]>();
  const previousHeading: number[] = [];
  let heading = -1;
  for (const [index, sentence] of all.entries()) {
    positions.set(sentence.id, index);
    previousHeading[index] = heading;
    if (sentence.kind === 'heading' && sentence !== title) heading = index;
    if (sentence.kind !== 'formula') {
      const members = paragraphs.get(sentence.paragraphId);
      if (members) members.push(index);
      else paragraphs.set(sentence.paragraphId, [index]);
    }
  }

  return (batch: readonly TranslationSentence[]): string => {
    if (!batch.length) return '';
    const batchIds = new Set(batch.map((s) => s.id));
    const paragraphIds = new Set(batch.map((s) => s.paragraphId));
    const firstIdx = positions.get(batch[0]!.id) ?? -1;
    const lastIdx = positions.get(batch.at(-1)!.id) ?? -1;
    const parts: string[] = [];
    if (title && !batchIds.has(title.id)) parts.push(`[Title] ${title.source}`);
    for (let idx = previousHeading[firstIdx] ?? -1; idx >= 0; idx = previousHeading[idx]!) {
      const candidate = all[idx]!;
      if (batchIds.has(candidate.id)) continue;
      parts.push(`[Section] ${candidate.source}`);
      break;
    }

    const neighbors: string[] = [];
    const before = all[firstIdx - 1];
    if (before && !batchIds.has(before.id) && before.kind !== 'formula' && !paragraphIds.has(before.paragraphId)) {
      neighbors.push(before.source);
    }
    const related = [...paragraphIds].flatMap((id) => paragraphs.get(id) ?? []).sort((a, b) => a - b);
    for (const index of related) {
      const sentence = all[index]!;
      if (!batchIds.has(sentence.id)) neighbors.push(sentence.source);
    }
    const next = lastIdx >= 0 ? all[lastIdx + 1] : undefined;
    if (next && !batchIds.has(next.id) && next.kind !== 'formula' && !paragraphIds.has(next.paragraphId)) {
      neighbors.push(next.source);
    }
    if (neighbors.length) parts.push(neighbors.join(' '));
    return parts.join('\n').slice(0, maxChars);
  };
}

export function packBatches(
  selected: TranslationSentence[],
  limits: Pick<ReturnType<typeof prepareTranslation>, 'sentences' | 'characters' | 'overhead'>,
  priorityPage?: number,
): TranslationSentence[][] {
  if (priorityPage !== undefined) {
    const isPriority = (s: TranslationSentence) => s.anchor.pages.some((p) => p.pageIndex === priorityPage);
    const priority = selected.filter(isPriority);
    if (priority.length) {
      const first = packBatches(priority.slice(0, 3), {
        ...limits,
        characters: Math.min(limits.characters, 800),
      })[0]!;
      return [
        first,
        ...packBatches(priority.slice(first.length), limits),
        ...packBatches(selected.filter((s) => !isPriority(s)), limits),
      ];
    }
  }
  const batches: TranslationSentence[][] = [];
  let size = 0;
  for (const sentence of selected) {
    const length = sentence.source.length + limits.overhead;
    let batch = batches.at(-1);
    if (
      !batch ||
      batch[0]!.anchor.pages[0]?.pageIndex !== sentence.anchor.pages[0]?.pageIndex ||
      batch.length >= limits.sentences ||
      size + length >= limits.characters
    ) {
      batch = [];
      batches.push(batch);
      size = 0;
    }
    batch.push(sentence);
    size += length;
  }
  return batches;
}

export function carryOutputs(
  latest: TranslationRun,
  sameEngine: boolean,
): Record<string, SentenceTranslation> {
  const outputs: Record<string, SentenceTranslation> = {};
  for (const [id, value] of Object.entries(latest.outputs)) {
    if (value.state === 'done' || sameEngine)
      outputs[id] = { ...value, engine: value.engine ?? savedEngineKey(latest.profile) };
  }
  return outputs;
}
