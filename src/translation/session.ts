import { allowTranslation } from './consent';
import { sentenceFinished } from '@/contracts/translation';
import type { DocumentRef } from '@/contracts/document';
import type {
  ExtractedPaper,
  TranslationRun,
  TranslationSentence,
  SentenceTranslation,
} from '@/contracts/translation';
import { TranslationStore } from '@/data/translation-store';
import { ModelSettingsStore } from '@/data/model-settings';
import { ImportTranslationJobs, type TranslationBackgroundJob } from './import-jobs';
import { EXTRACTION_VERSION } from './extract';
import { prepareTranslation, packBatches, carryOutputs, createBatchContext } from './task-engine';
import { llmTranslationSettings } from './settings';
import { savedEngineKey } from './resolve';
import type { TranslationEngine } from './engine';
import { TranslationError, retryPolicy } from './errors';
import { runTranslationQueue, waitForRetry } from './queue';

const message = (e: unknown) => (e instanceof Error ? e.message : '翻译没有完成，请重试。');
export { decodeTranslations } from './output';

const UI_COALESCE_MS = 40;
const DELTA_COALESCE_MS = 180;

interface StartOptions {
  automatic?: boolean;
  priorityPage?: number;
  bypassContentCache?: boolean;
}

export class TranslationSession {
  engineOverride?: string;
  failure?: { message: string; engine?: string; beforeRun: boolean };
  private lastRetry?: () => Promise<void>;
  retryLast() {
    return this.saveFailed ? this.retrySave() : this.lastRetry?.();
  }
  requestScope?: { page?: number; ids?: string[] };
  paper?: ExtractedPaper;
  run?: TranslationRun;
  loading = true;
  error?: string;
  extractProgress = 0;
  saveFailed = false;
  activeRequests = 0;
  retrying = new Map<string, string>();
  private db = new TranslationStore();
  private settings = new ModelSettingsStore();
  private abort = new AbortController();
  private active?: Promise<void>;
  private taskAbort?: AbortController;
  private taskRun?: TranslationRun;
  private loadingTask?: Promise<void>;
  private disposed = false;
  private leaving = false;
  private closing?: Promise<boolean>;
  private pendingWrites = 0;
  private pauseRequested = false;
  private userPaused = false;
  private persistedRevision?: string;
  private writeTail: Promise<void> = Promise.resolve();
  private changes?: BroadcastChannel;
  private autoTask = false;
  private refreshing = false;
  private dirty = false;
  private uiTimer?: ReturnType<typeof setTimeout>;
  private deltaTimer?: ReturnType<typeof setTimeout>;
  private dirtyOutputs: Record<string, SentenceTranslation> = {};
  private unsavedStreamText = false;
  private activeJobSpec?: {
    language: string;
    page?: number;
    onlyIds?: string[];
    engineOverride?: string;
    continueInBackground: boolean;
  };
  private pendingHandoff?: TranslationBackgroundJob;

  constructor(
    readonly ref: DocumentRef,
    private extract: (signal: AbortSignal, progress: (n: number) => void) => Promise<ExtractedPaper>,
    private changed: () => void,
    readonly selection?: NonNullable<TranslationRun['selection']>,
  ) {
    if (!selection && typeof BroadcastChannel !== 'undefined') {
      this.changes = new BroadcastChannel('paperpane-translation-runs');
      this.changes.onmessage = ({ data }) => {
        if (data?.documentId !== ref.documentId || data.fileVersion !== ref.fileVersion) return;
        if (data.type === 'pause') {
          this.userPaused = true;
          if (this.active) void this.pause();
          return;
        }
        if (data.type === 'saved') void this.refreshSavedRun().catch(() => {});
      };
    }
  }

  private update() {
    if (!this.disposed) this.changed();
  }

  private scheduleUpdate() {
    if (this.disposed || this.uiTimer !== undefined) return;
    this.uiTimer = setTimeout(() => {
      this.uiTimer = undefined;
      this.update();
    }, UI_COALESCE_MS);
  }

  private flushUpdate() {
    if (this.uiTimer !== undefined) {
      clearTimeout(this.uiTimer);
      this.uiTimer = undefined;
    }
    this.update();
  }

  private clearDeltaTimer() {
    if (this.deltaTimer !== undefined) {
      clearTimeout(this.deltaTimer);
      this.deltaTimer = undefined;
    }
  }

  private scheduleDeltaFlush(onSaveStats?: (ms: number) => void) {
    if (this.disposed || this.saveFailed || this.deltaTimer !== undefined) return;
    this.deltaTimer = setTimeout(() => {
      this.deltaTimer = undefined;
      void this.flushDelta(onSaveStats).catch(() => {});
    }, DELTA_COALESCE_MS);
  }

  private flushDelta(onSaveStats?: (ms: number) => void): Promise<void> {
    this.clearDeltaTimer();
    if (!Object.keys(this.dirtyOutputs).length || !this.run || !this.persistedRevision || this.saveFailed) {
      return Promise.resolve();
    }
    this.pendingWrites++;
    const write = this.writeTail
      .catch(() => {})
      .then(async () => {
        if (!this.run || !this.persistedRevision || this.saveFailed) return;
        const patch = this.dirtyOutputs;
        if (!Object.keys(patch).length) return;
        this.dirtyOutputs = {};
        const started = performance.now();
        try {
          await this.db.saveDelta(this.ref, this.run.id, this.persistedRevision, {
            updatedAt: new Date().toISOString(),
            outputs: patch,
          });
          onSaveStats?.(Math.round(performance.now() - started));
          this.changes?.postMessage({ type: 'saved', ...this.ref });
        } catch (e) {
          this.dirtyOutputs = { ...patch, ...this.dirtyOutputs };
          this.saveFailed = true;
          this.error = '译文未能保存，请保持此页打开后重试保存。' + message(e);
          this.taskAbort?.abort();
          this.flushUpdate();
          throw new TranslationError(this.error, false, true);
        }
      });
    const tracked = write.finally(() => {
      this.pendingWrites--;
      this.scheduleUpdate();
    });
    this.writeTail = tracked;
    return tracked;
  }

  load() {
    return (this.loadingTask ??= this.loadPaper());
  }

  private async loadPaper() {
    try {
      this.paper = this.selection ? undefined : await this.db.extraction(this.ref, EXTRACTION_VERSION);
      this.abort.signal.throwIfAborted();
      if (!this.paper) {
        this.paper = await this.extract(this.abort.signal, (n) => {
          this.extractProgress = n;
          this.scheduleUpdate();
        });
        this.abort.signal.throwIfAborted();
        if (!this.selection) await this.db.saveExtraction(this.paper);
      }
      this.abort.signal.throwIfAborted();
      const latest = await this.db.latest(this.ref, this.selection?.key);
      this.abort.signal.throwIfAborted();
      this.run = latest;
      this.persistedRevision = latest?.revision;
      if (this.run) this.run.sessionId ??= this.run.id;
      if (this.run?.extractionVersion !== this.paper.version) {
        this.run = undefined;
        this.persistedRevision = undefined;
      }
      if (
        this.run &&
        ['running', 'pausing'].includes(this.run.phase) &&
        !(await navigator.locks.query()).held?.some((lock) => lock.name === this.lockName)
      ) {
        this.run.phase = 'interrupted';
        for (const o of Object.values(this.run.outputs)) if (o.state === 'streaming') o.state = 'partial';
      }
    } catch (e) {
      if (!this.abort.signal.aborted) this.error = message(e);
    } finally {
      this.loading = false;
      this.flushUpdate();
    }
  }

  /** All workers share one revisioned write queue. Snapshot when dequeued, never stale worker copies. */
  private save(recover = false, recordChange = true, onSaveStats?: (ms: number) => void): Promise<void> {
    this.clearDeltaTimer();
    this.pendingWrites++;
    const write = this.writeTail
      .catch(() => {})
      .then(async () => {
        if (!this.run) return;
        if (this.saveFailed && !recover) throw new TranslationError('译文尚未保存，请先重试保存。', false, true);
        const savedDirty = this.dirtyOutputs;
        this.dirtyOutputs = {};
        const next = {
          ...structuredClone(this.run),
          revision: crypto.randomUUID(),
          updatedAt: new Date().toISOString(),
        };
        const started = performance.now();
        try {
          await this.db.saveRun(next, this.persistedRevision, { recordChange });
          onSaveStats?.(Math.round(performance.now() - started));
          this.run.revision = next.revision;
          this.persistedRevision = next.revision;
          this.unsavedStreamText = false;
          this.saveFailed = false;
          this.changes?.postMessage({ type: 'saved', ...this.ref });
        } catch (e) {
          this.dirtyOutputs = { ...savedDirty, ...this.dirtyOutputs };
          this.saveFailed = true;
          this.taskAbort?.abort();
          throw new TranslationError('译文未能保存，请保持此页打开后重试保存。' + message(e), false, true);
        }
        this.flushUpdate();
      });
    const tracked = write.finally(() => {
      this.pendingWrites--;
      this.flushUpdate();
    });
    this.writeTail = tracked;
    return tracked;
  }

  needsRepeat(page?: number) {
    return (
      this.paper?.sentences.some(
        (s) =>
          (page === undefined || s.anchor.pages.some((p) => p.pageIndex === page)) &&
          ['partial', 'failed', 'streaming'].includes(this.run?.outputs[s.id]?.state ?? ''),
      ) ?? false
    );
  }

  resume(language: string) {
    return this.start(language, undefined, true, this.run?.requested);
  }

  startAutomatic(language: string, priorityPage?: number) {
    return this.start(language, undefined, true, undefined, false, { automatic: true, priorityPage });
  }

  private async refreshSavedRun() {
    this.dirty = true;
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      while (this.dirty) {
        this.dirty = false;
        if (this.active || this.disposed || this.saveFailed || !this.paper) return;
        if (this.loadingTask) await this.loadingTask;
        const before = this.run,
          latest = await this.db.latest(this.ref);
        if (
          !this.active &&
          !this.disposed &&
          !this.saveFailed &&
          this.run === before &&
          latest &&
          (latest.revision !== before?.revision || latest.updatedAt !== before?.updatedAt) &&
          latest.extractionVersion === this.paper.version
        ) {
          this.run = latest;
          this.persistedRevision = latest.revision;
          this.error = undefined;
          this.flushUpdate();
        }
      }
    } finally {
      this.refreshing = false;
    }
  }

  pauseAutomatic() {
    if (this.autoTask) return this.pause();
  }

  async pauseFromReader() {
    this.userPaused = true;
    this.pendingHandoff = undefined;
    if (!this.selection) {
      const jobs = new ImportTranslationJobs();
      await jobs.remove(this.ref).catch(() => {}).finally(() => jobs.close().catch(() => {}));
    }
    if (!this.active) this.changes?.postMessage({ type: 'pause', ...this.ref });
    return this.pause();
  }

  start(
    language: string,
    page?: number,
    retry = false,
    onlyIds?: string[],
    replace = false,
    options: StartOptions = {},
  ): Promise<void> {
    if (this.active) return this.active;
    if (this.loading || !this.paper || this.disposed || this.leaving) return Promise.resolve();
    this.failure = undefined;
    this.userPaused = false;
    this.pendingHandoff = undefined;
    const before = this.run?.revision;
    const requestOptions = { ...options, bypassContentCache: options.bypassContentCache ?? replace };
    this.lastRetry = () => this.start(
      language, page, true, onlyIds, replace && this.run?.revision === before, requestOptions,
    );
    this.autoTask = !!options.automatic;
    this.taskAbort = new AbortController();
    const signal = AbortSignal.any([this.abort.signal, this.taskAbort.signal]);
    this.pauseRequested = false;
    this.requestScope = { page, ids: onlyIds };
    this.active = this.execute(language, page, retry, signal, onlyIds, replace, requestOptions)
      .catch((e) => {
        // Cancellation persistence belongs inside the lock, never on an old loaded snapshot.
        if (signal.aborted && !this.saveFailed) return;
        this.error = message(e);
        this.failure = {
          message: this.error,
          engine: this.engineOverride ?? this.run?.profile.engine?.key,
          beforeRun: this.run?.revision === before,
        };
        this.flushUpdate();
      })
      .finally(() => {
        this.active = undefined;
        this.activeJobSpec = undefined;
        this.autoTask = false;
        this.taskAbort = undefined;
        this.retrying.clear();
        this.flushUpdate();
      });
    return this.active;
  }

  private get lockName() {
    return `paperpane-translation:${this.ref.documentId}:${this.ref.fileVersion}${this.selection ? `:selection:${this.selection.key}` : ''}`;
  }

  private async execute(
    language: string,
    page: number | undefined,
    retry: boolean,
    signal: AbortSignal,
    onlyIds?: string[],
    replace = false,
    options: StartOptions = {},
  ) {
    if (!navigator.locks) throw new Error('当前浏览器不支持任务互斥锁，请使用新版 Chrome 或 Edge。');

    const runWithLock = async (lock: unknown): Promise<'acquired' | 'busy'> => {
      if (!lock) return 'busy';
      await this.executeLocked(language, page, retry, signal, onlyIds, replace, options);
      return 'acquired';
    };

    let outcome = await navigator.locks.request(this.lockName, { ifAvailable: true }, runWithLock);
    if (outcome === 'busy') {
      if (options.automatic) return;
      if (!this.selection) {
        const latest = await this.db.latest(this.ref);
        // If background/another context is already translating the compatible run and the user didn't ask to replace, subscribe to it.
        if (
          !replace &&
          latest &&
          latest.extractionVersion === this.paper!.version &&
          latest.profile.language === language &&
          latest.phase === 'running'
        ) {
          this.run = latest;
          this.persistedRevision = latest.revision;
          this.flushUpdate();
          return;
        }
        // If the user explicitly asked to replace or switch language/scope, politely stop background worker and wait briefly for lock release.
        this.changes?.postMessage({ type: 'pause', ...this.ref });
        const jobs = new ImportTranslationJobs();
        await jobs.remove(this.ref).catch(() => {}).finally(() => jobs.close().catch(() => {}));
        const deadline = Date.now() + 2500;
        while (Date.now() < deadline && outcome === 'busy') {
          await waitForRetry(120, signal);
          outcome = await navigator.locks.request(this.lockName, { ifAvailable: true }, runWithLock);
        }
      }
      if (outcome === 'busy') {
        throw new Error('这篇论文正在另一个窗口翻译，请在那里暂停后再操作。');
      }
    }
  }

  private async executeLocked(
    language: string,
    page: number | undefined,
    retry: boolean,
    signal: AbortSignal,
    onlyIds?: string[],
    replace = false,
    options: StartOptions = {},
  ) {
    try {
      signal.throwIfAborted();
      this.error = undefined;
      if (this.saveFailed) await this.save(true);
      signal.throwIfAborted();
      const latest = await this.db.latest(this.ref, this.selection?.key);
      signal.throwIfAborted();
      const candidates = this.paper!.sentences.filter(
        (s) =>
          s.kind !== 'formula' &&
          (!onlyIds || onlyIds.includes(s.id)) &&
          (page === undefined || s.anchor.pages.some((p) => p.pageIndex === page)),
      );
      if (options.automatic) {
        if (!candidates.length) return;
        if (
          latest?.extractionVersion === this.paper!.version &&
          latest.profile.language === language &&
          (['paused', 'failed'].includes(latest.phase) ||
            candidates.every((s) => sentenceFinished(latest.outputs[s.id])))
        ) {
          this.run = latest;
          this.persistedRevision = latest.revision;
          this.flushUpdate();
          return;
        }
      }
      const compatible =
        latest &&
        latest.extractionVersion === this.paper!.version &&
        latest.profile.language === language &&
        (latest.profile.sourceLanguage ?? 'auto') === (this.selection?.sourceLanguage ?? 'auto');
      if (
        candidates.length &&
        (replace || !compatible || candidates.some((s) => latest.outputs[s.id]?.state !== 'done'))
      ) {
        if (
          !(await allowTranslation(
            signal,
            undefined,
            this.engineOverride?.startsWith('mt:') ? 'translation' : 'models',
          ))
        )
          return;
      }
      signal.throwIfAborted();
      const resolved = await this.settings.resolveTranslationEngine(
        this.selection ? 'selection' : 'paper',
        this.engineOverride,
      );
      signal.throwIfAborted();
      const task = prepareTranslation(resolved, language, this.selection?.sourceLanguage);
      const continueInBackground =
        !this.selection &&
        (resolved.kind === 'llm'
          ? llmTranslationSettings(resolved.connection.view.runtime).continueInBackground
          : true);
      this.activeJobSpec = {
        language,
        page,
        onlyIds,
        engineOverride: this.engineOverride,
        continueInBackground,
      };
      const same =
        compatible &&
        savedEngineKey(latest.profile) === resolved.key &&
        latest.profile.promptVersion === task.profile.promptVersion;
      if (retry && onlyIds && latest && !compatible)
        throw new Error('原文或翻译语言已变化，请重新开始翻译。');
      const continuing = !!(
        retry &&
        !replace &&
        same &&
        candidates.every((s) => latest.requested.includes(s.id))
      );
      const bypassContentCache = options.bypassContentCache || (retry && compatible && latest.bypassContentCache);
      const now = new Date().toISOString();
      this.run = continuing
        ? latest!
        : {
            ...this.ref,
            id: crypto.randomUUID(),
            sessionId: crypto.randomUUID(),
            revision: 'new',
            parentRunId: latest?.id,
            extractionVersion: this.paper!.version,
            createdAt: now,
            updatedAt: now,
            selection: this.selection ? structuredClone(this.selection) : undefined,
            scope: this.selection
              ? { kind: 'selection', ids: candidates.map((s) => s.id) }
              : onlyIds && latest?.scope
                ? structuredClone(latest.scope)
                : page === undefined
                  ? { kind: 'document' }
                  : { kind: 'page', page },
            profile: task.profile,
            phase: 'idle',
            requested: candidates.map((s) => s.id),
            outputs: compatible ? carryOutputs(latest, !!same) : {},
            attempts: [],
          };
      if (bypassContentCache) this.run.bypassContentCache = true;
      // No await between adopting the snapshot and its matching expected revision.
      this.persistedRevision = continuing ? latest!.revision : undefined;
      this.taskRun = this.run;
      this.run.sessionId ??= this.run.id;
      if (replace) for (const sentence of candidates) delete this.run.outputs[sentence.id];
      const selected = candidates.filter((s) => !sentenceFinished(this.run!.outputs[s.id]));
      if (!selected.length) {
        if (!candidates.length) this.error = '此页没有可翻译文字，扫描件暂不支持。';
        else {
          this.run.phase = 'completed';
          this.run.error = undefined;
          await this.save(false, true);
          signal.throwIfAborted();
        }
        this.flushUpdate();
        return;
      }
      this.run.phase = 'running';
      this.run.error = undefined;
      for (const s of selected)
        this.run.outputs[s.id] = {
          ...this.run.outputs[s.id],
          text: this.run.outputs[s.id]?.text ?? '',
          state: 'pending',
        };
      const batches = packBatches(selected, task, page === undefined ? options.priorityPage : undefined);
      const batchContext = createBatchContext(this.paper!, task.maxContextCharacters ?? 8000);
      const requests = new Map<TranslationSentence[], { context: string; hash: string }>();
      let pending = batches;
      if (task.cacheProfile) {
        const keys = await Promise.all(batches.map(async (batch) => {
          const context = batchContext(batch);
          const inputs = JSON.stringify([
            task.cacheProfile, EXTRACTION_VERSION, language, this.selection?.sourceLanguage ?? 'auto', context,
            batch.map((s) => [s.source, s.warnings]),
          ]);
          const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(inputs));
          const hash = [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, '0')).join('');
          requests.set(batch, { context, hash });
          return hash;
        }));
        signal.throwIfAborted();
        if (!bypassContentCache) {
          const hits = await this.db.readCachedBatches(keys).catch(() => []);
          signal.throwIfAborted();
          pending = batches.filter((batch, index) => {
            const output = hits[index];
            if (!Array.isArray(output) || output.length !== batch.length ||
                output.some((item) => typeof item?.text !== 'string' || !item.text.trim())) {
              return true;
            }
            const engine = savedEngineKey(this.run!.profile);
            batch.forEach((sentence, i) => {
              const { text, inferredMath } = output[i]!;
              this.run!.outputs[sentence.id] = {
                text, inferredMath, engine, state: 'done', format: 'markdown-math-v1',
              };
            });
            return false;
          });
        }
      }
      await this.save(false, true);
      signal.throwIfAborted();
      this.flushUpdate();
      const minInterval = task.minInterval ?? Math.ceil(60_000 / task.rpm);
      const initialInterval = task.initialInterval ?? minInterval;
      const remainingSentences = (batch: TranslationSentence[]) =>
        batch.filter((s) => !sentenceFinished(this.run!.outputs[s.id]));
      let contentExhausted = false;
      const result = await runTranslationQueue(pending, {
        concurrency: task.concurrency,
        initialConcurrency: task.initialConcurrency ?? task.concurrency,
        signal,
        minInterval,
        initialInterval,
        execute: async (batch, retryRound, requestSignal, pacing) => {
          for (const sentence of batch) this.retrying.delete(sentence.id);
          if (!this.retrying.size) this.run!.error = undefined;
          this.scheduleUpdate();
          const remaining = remainingSentences(batch);
          if (remaining.length) {
            const cachedRequest = retryRound === 0 && remaining.length === batch.length
              ? requests.get(batch) : undefined;
            await this.translateBatch(
              task.engine,
              remaining,
              language,
              resolved.revision,
              retryRound,
              requestSignal,
              cachedRequest?.context ?? batchContext(remaining),
              pacing.effectiveInterval,
              cachedRequest?.hash,
            );
          }
        },
        split: (batch) => {
          const remaining = remainingSentences(batch);
          const middle = Math.ceil(remaining.length / 2);
          return [remaining.slice(0, middle), remaining.slice(middle)].filter((part) => part.length);
        },
        fallback: resolved.kind === 'llm'
          ? (batch) => batch.length > 1 ? remainingSentences(batch).map((sentence) => [sentence]) : []
          : undefined,
        onContentExhausted: async (batch, reason) => {
          signal.throwIfAborted();
          for (const sentence of remainingSentences(batch)) {
            const previous = this.run!.outputs[sentence.id];
            this.run!.outputs[sentence.id] = { ...previous, state: 'failed', text: previous?.text ?? '', error: reason };
            contentExhausted = true;
          }
          await this.save(false, false);
          this.flushUpdate();
        },
        onRetry: async (batch, attempt, delay, error) => {
          for (const sentence of batch)
            if (this.run!.outputs[sentence.id]?.state !== 'done')
              this.retrying.set(sentence.id, `第 ${attempt} 轮恢复，等待 ${Math.ceil(delay / 1000)} 秒`);
          this.run!.error = error;
          await this.save(false, false);
          this.flushUpdate();
        },
      });
      if (this.saveFailed) throw new Error('译文未能保存，请保持此页打开后重试保存。');
      this.retrying.clear();
      const errors = new Set(result.errors);
      if (contentExhausted) errors.add('部分译文未完成，已保留收到的内容。');
      this.run.error = errors.size ? [...errors].join(' ') : undefined;
      this.run.phase =
        this.pauseRequested || this.abort.signal.aborted
          ? 'paused'
          : errors.size
            ? 'failed'
            : this.run.requested.every((id) => sentenceFinished(this.run!.outputs[id]))
              ? 'completed'
              : 'paused';
      await this.save(false, true);
      signal.throwIfAborted();
      if (errors.size) throw new Error(this.run.error);
    } catch (e) {
      if (signal.aborted && !this.saveFailed) {
        // Early cancellation never owns the previously loaded run and must not save it.
        if (this.taskRun) {
          for (const o of Object.values(this.taskRun.outputs)) {
            if (o.state === 'streaming') o.state = o.text ? 'partial' : 'pending';
          }
          this.taskRun.phase = 'paused';
          this.taskRun.error = undefined;
          await this.save(false, true);
        }
        return;
      }
      if (this.taskRun) {
        this.taskRun.phase = 'failed';
        this.taskRun.error = message(e);
        if (!this.saveFailed) await this.save(false, true).catch(() => {});
      }
      throw e;
    } finally {
      this.taskRun = undefined;
    }
  }

  private async translateBatch(
    engine: TranslationEngine,
    batch: TranslationSentence[],
    language: string,
    configRevision: string,
    retryRound: number,
    signal: AbortSignal,
    context: string,
    minIntervalMs: number,
    cacheHash?: string,
  ) {
    const run = this.run!;
    const attempt = {
      id: crypto.randomUUID(),
      sessionId: run.sessionId ?? run.id,
      sentenceIds: batch.map((s) => s.id),
      raw: '',
      startedAt: new Date().toISOString(),
      configRevision,
      promptVersion: run.profile.promptVersion,
      engine: engine.id,
      retryRound,
      state: 'running' as const,
      diagnostics: undefined as TranslationRun['attempts'][number]['diagnostics'],
    };
    run.attempts.push(attempt);
    const a = run.attempts.at(-1)!;
    for (const s of batch)
      run.outputs[s.id] = {
        ...run.outputs[s.id],
        text: run.outputs[s.id]?.text ?? '',
        state: 'streaming',
      };
    let batchSaveMs = 0,
      batchSaveCount = 0;
    const addSaveStat = (ms: number) => {
      batchSaveMs += ms;
      batchSaveCount++;
      a.diagnostics = {
        ...a.diagnostics,
        timings: { ...a.diagnostics?.timings, saveMs: batchSaveMs, saveCount: batchSaveCount },
      };
    };

    this.activeRequests++;
    this.flushUpdate();
    try {
      signal.throwIfAborted();
      if (this.saveFailed) throw new TranslationError('译文尚未保存，请先重试保存。', false, true);
      await engine.translate(
        {
          sentences: batch,
          context,
          language,
          sourceLanguage: this.selection?.sourceLanguage,
          signal,
          sessionId: run.sessionId ?? run.id,
          retryRound,
          minIntervalMs,
          onDiagnostics: (detail) => {
            a.diagnostics = {
              ...detail,
              timings: {
                ...detail.timings,
                ...(batchSaveCount ? { saveMs: batchSaveMs, saveCount: batchSaveCount } : {}),
              },
            };
          },
        },
        async (output) => {
          if (this.saveFailed) throw new TranslationError('译文尚未保存，请先重试保存。', false, true);
          if (output.raw) {
            a.raw += output.raw;
            this.unsavedStreamText = true;
          }
          let completedAny = false;
          for (const value of output.sentences) {
            if (!a.sentenceIds.includes(value.id)) continue;
            // Keep the previous readable draft while a retry is still streaming.
            const previous = run.outputs[value.id];
            if (!value.complete && previous?.error && previous.text) continue;
            const entry: SentenceTranslation = {
              engine: savedEngineKey(run.profile),
              text: value.text,
              state: value.complete ? 'done' : 'streaming',
              format: 'markdown-math-v1',
              inferredMath: value.inferredMath,
            };
            run.outputs[value.id] = entry;
            if (value.complete) {
              this.dirtyOutputs[value.id] = structuredClone(entry);
              completedAny = true;
            }
          }
          if (completedAny) {
            this.scheduleDeltaFlush(addSaveStat);
            this.flushUpdate();
          } else if (output.sentences.length) {
            this.scheduleUpdate();
          }
        },
      );
      a.state = 'complete';
      a.finishedAt = new Date().toISOString();
      await this.save(false, false, addSaveStat);
      if (cacheHash && !a.diagnostics?.thinkingFallback && !signal.aborted &&
          batch.every((s) => run.outputs[s.id]?.state === 'done')) {
        const outputs = batch.map((s) => {
          const { text, inferredMath } = run.outputs[s.id]!;
          return { text, inferredMath };
        });
        await this.db.saveCachedBatch(this.ref, cacheHash, outputs).catch(() => {});
      }
    } catch (e) {
      const reason = signal.aborted ? '请求已停止，已收到的译文保留。' : message(e);
      for (const s of batch) {
        const old = run.outputs[s.id]!;
        if (old.state !== 'done')
          run.outputs[s.id] = { ...old, state: old.text ? 'partial' : 'failed', error: reason };
      }
      a.state = a.raw ? 'partial' : 'failed';
      a.error = reason;
      a.finishedAt = new Date().toISOString();
      a.diagnostics = {
        ...a.diagnostics,
        ...retryPolicy(e).diagnostics,
        ...(signal.aborted ? { category: 'cancelled' } : {}),
      };
      if (!this.saveFailed && !signal.aborted) await this.save(false, false, addSaveStat);
      // A lost terminal frame must not resend sentences already durably received in full.
      if (!batch.every((s) => run.outputs[s.id]?.state === 'done') || this.saveFailed) throw e;
    } finally {
      a.finishedAt ??= new Date().toISOString();
      this.activeRequests--;
      this.flushUpdate();
    }
  }

  async pause() {
    if (!this.leaving) this.userPaused = true;
    if (!this.active) return;
    if (!this.pauseRequested) {
      this.pauseRequested = true;
      if (this.taskRun) this.taskRun.phase = 'pausing';
      this.taskAbort?.abort();
      this.flushUpdate();
    }
    await this.active;
  }

  async retrySave() {
    await this.active;
    if (!this.saveFailed || this.disposed) return;
    try {
      // Recovery must not race snapshot adoption by a new start in this or another window.
      await navigator.locks.request(this.lockName, { ifAvailable: true }, async (lock) => {
        if (!lock) throw new Error('这篇论文正在另一个窗口翻译，请在那里暂停后再重试保存。');
        await this.save(true, true);
      });
      this.error = undefined;
      this.failure = undefined;
    } catch (e) {
      this.error = message(e);
      this.failure = { message: this.error, engine: this.engineOverride, beforeRun: false };
    }
    this.flushUpdate();
  }

  output(id: string): SentenceTranslation {
    return this.run?.outputs[id] ?? { text: '', state: 'pending' };
  }

  get hasUnsavedChanges() {
    return (
      this.unsavedStreamText ||
      Object.keys(this.dirtyOutputs).length > 0 ||
      !!this.active ||
      this.pendingWrites > 0 ||
      this.saveFailed
    );
  }

  /** Hold new starts while a document switch waits for in-flight output and durable writes. */
  async prepareToLeave(): Promise<boolean> {
    this.leaving = true;
    const spec = this.active && !this.userPaused && !this.selection ? this.activeJobSpec : undefined;
    await this.pause();
    if (Object.keys(this.dirtyOutputs).length > 0 || this.unsavedStreamText) {
      await this.save(false, true).catch(() => {});
    }
    await this.writeTail.catch(() => {});
    if (
      !this.saveFailed &&
      spec?.continueInBackground &&
      this.run &&
      this.run.phase === 'paused' &&
      this.run.requested.some((id) => !sentenceFinished(this.run!.outputs[id]))
    ) {
      this.pendingHandoff = {
        ...this.ref,
        retry: true,
        background: true,
        language: spec.language,
        page: spec.page,
        onlyIds: spec.onlyIds,
        engineOverride: spec.engineOverride,
      };
    }
    return !this.saveFailed;
  }

  cancelLeave() {
    if (!this.disposed) {
      this.leaving = false;
      this.pendingHandoff = undefined;
    }
  }

  dispose(): Promise<boolean> {
    if (this.disposed) return Promise.resolve(true);
    if (this.closing) return this.closing;
    this.closing = (async () => {
      if (!(await this.prepareToLeave())) {
        this.cancelLeave();
        return false;
      }
      const handoff = this.pendingHandoff;
      this.pendingHandoff = undefined;
      this.clearDeltaTimer();
      if (this.uiTimer !== undefined) {
        clearTimeout(this.uiTimer);
        this.uiTimer = undefined;
      }
      this.abort.abort();
      await this.loadingTask;
      this.disposed = true;
      this.changes?.close();
      await Promise.all([this.db.close(), this.settings.close()]);

      const extRuntime = (globalThis as unknown as { chrome?: { runtime?: { id?: string; sendMessage?: (m: unknown) => Promise<unknown> } } }).chrome?.runtime;
      if (handoff && extRuntime?.id && typeof extRuntime.sendMessage === 'function') {
        const jobs = new ImportTranslationJobs();
        await jobs
          .enqueue(handoff)
          .then(() => extRuntime.sendMessage!({ type: 'WAKE_IMPORT_TRANSLATOR', docId: handoff.documentId }))
          .catch(() => {})
          .finally(() => jobs.close().catch(() => {}));
      }
      return true;
    })().finally(() => {
      this.closing = undefined;
    });
    return this.closing;
  }
}
