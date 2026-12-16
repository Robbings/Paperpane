import { networkFailure } from '@/translation/problems';
import { chatRequestOptions } from './model-providers';
import { supportsModelOperation, endpointUrl } from './model-configuration';
import { streamAcpTranslation } from './acp-transport';
import { modelSlot, coolModel, recordModelTokens } from '@/ai/limit';
import type { TranslationDiagnostics, TranslationStageTimings, TranslationTokenUsage } from '@/contracts/translation';
import { TranslationError, safeDetail } from '@/translation/errors';
import type { Connection } from './connection';
import { hasImportOrigin } from '@/document/permissions';
import { translationOutputLimit, translationReasoningPlan } from './model-capabilities';

interface ResponseBody {
  status?: string;
  usage?: Record<string, unknown>;
  output?: { type?: string; content?: { type?: string; text?: string }[] }[];
}

interface RequestContext {
  sessionId: string;
  onDiagnostics?: (value: TranslationDiagnostics) => void;
  minIntervalMs?: number;
  estimatedTokens?: number;
  tpmLimit?: number;
}

const unsupportedThinkingEndpoints = new Set<string>();
export function resetTranslationCapabilityCache() {
  unsupportedThinkingEndpoints.clear();
}

const responseText = (body: ResponseBody) =>
  body.output
    ?.filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .filter((content) => content.type === 'output_text')
    .map((content) => content.text ?? '')
    .join('') ?? '';

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};

function parseUsage(raw: unknown): TranslationTokenUsage | undefined {
  const u = object(raw);
  const inDetails = object(u.input_tokens_details ?? u.prompt_tokens_details);
  const outDetails = object(u.output_tokens_details ?? u.completion_tokens_details);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
  const inputTokens = num(u.input_tokens ?? u.prompt_tokens);
  const outputTokens = num(u.output_tokens ?? u.completion_tokens);
  const reasoningTokens = num(outDetails.reasoning_tokens ?? u.reasoning_tokens);
  const cachedTokens = num(inDetails.cached_tokens ?? u.cache_read_input_tokens);
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    reasoningTokens === undefined &&
    cachedTokens === undefined
  )
    return undefined;
  return { inputTokens, outputTokens, reasoningTokens, cachedTokens };
}

function isThinkingParamRejection(status: number, detail: unknown, secret?: string): boolean {
  if (status !== 400 && status !== 422) return false;
  const root = object(detail),
    nested = object(root.error ?? object(root.response).error);
  const info = Object.keys(nested).length ? nested : root;
  const param = String(info.param ?? info.field ?? '');
  const text = safeDetail(
    `${info.code ?? ''} ${info.type ?? ''} ${param} ${info.message ?? (typeof root.error === 'string' ? root.error : JSON.stringify(root))}`,
    secret ? [secret] : [],
  ) ?? '';
  if (/insufficient_quota|invalid_api_key|authentication|permission_denied|model_not_found|billing/i.test(text))
    return false;
  const mentionsThinking = /\b(?:thinking|thinking_budget|thinking_config|enable_thinking|reasoning_effort|reasoning)\b/i.test(text);
  const isParamError =
    /unsupported|unknown|unrecognized|unexpected|invalid|not\s+support|extra_forbidden|not\s+allowed|cannot\s+be\s+disabled|不支持|无效|未知参数/i.test(
      text,
    );
  return mentionsThinking && isParamError;
}

/** One transport attempt only (plus automatic thinking-param downgrade on HTTP 400). The task scheduler owns backoff and circuit breaking. */
export async function streamTranslationText(
  connection: Connection,
  messages: { role: 'system' | 'user'; content: string }[],
  signal: AbortSignal,
  onText: (text: string) => Promise<void>,
  context: RequestContext,
) {
  const slotRequestedAt = performance.now();
  return modelSlot(
    connection,
    signal,
    () => streamTranslationAttempt(connection, messages, signal, onText, context, slotRequestedAt),
    {
      minIntervalMs: context.minIntervalMs,
      estimatedTokens: context.estimatedTokens,
      tpmLimit: context.tpmLimit,
    },
  );
}

async function streamTranslationAttempt(
  connection: Connection,
  messages: { role: 'system' | 'user'; content: string }[],
  signal: AbortSignal,
  onText: (text: string) => Promise<void>,
  context: RequestContext,
  slotRequestedAt: number,
) {
  const attemptStartedAt = performance.now();
  const slotWaitMs = Math.max(0, Math.round(attemptStartedAt - slotRequestedAt));
  const responses = connection.endpoint.protocol === 'openai-responses';
  if (!supportsModelOperation(connection.endpoint.protocol, 'translation'))
    throw new TranslationError('当前翻译暂不支持此接口协议。', false, true);
  if (connection.endpoint.protocol === 'antigravity-acp')
    return streamAcpTranslation(connection, messages, signal, onText, context, slotRequestedAt);
  const base = endpointUrl(connection.endpoint.baseUrl);
  const url = base + (responses ? '/responses' : '/chat/completions');
  if (!(await hasImportOrigin(url)))
    throw new TranslationError('请在模型设置中保存并授予此接口的访问权限。', false, true);

  const idleMs = Math.max(1000, connection.view.runtime.timeoutSec * 1000);
  const maxTotalMs = Math.max(idleMs * 4, 600_000);
  const idleController = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let idleTimedOut = false;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      idleController.abort(new DOMException('Model idle timeout', 'TimeoutError'));
    }, idleMs);
  };
  const totalTimeout = AbortSignal.timeout(maxTotalMs);
  const combined = AbortSignal.any([signal, idleController.signal, totalTimeout]);

  let timings: TranslationStageTimings = { slotWaitMs };
  let usage: TranslationTokenUsage | undefined;
  let diagnostics: TranslationDiagnostics = { timings };
  const clean = (v: unknown) => safeDetail(v, [connection.key]);
  const report = (value: Partial<TranslationDiagnostics>) => {
    if (value.timings) timings = { ...timings, ...value.timings };
    if (value.usage) usage = { ...usage, ...value.usage };
    diagnostics = { ...diagnostics, ...value, timings, ...(usage ? { usage } : {}) };
    context.onDiagnostics?.(diagnostics);
  };

  const elapsed = () => Math.max(0, Math.round(performance.now() - attemptStartedAt));
  const isTimedOut = () => idleTimedOut || totalTimeout.aborted;

  const transport = async <T>(action: () => Promise<T>): Promise<T> => {
    try {
      return await action();
    } catch (e) {
      if (signal.aborted) throw signal.reason;
      const text = networkFailure;
      report({ category: isTimedOut() ? 'timeout' : 'network', message: text, timings: { totalMs: elapsed() } });
      throw new TranslationError(text, true, false, 0, 'service', diagnostics);
    }
  };

  const failure = (value: unknown, fallback: string, status?: number, reason?: string): TranslationError => {
    const root = object(value),
      nested = object(root.error ?? object(root.response).error);
    const detail = Object.keys(nested).length ? nested : root;
    const code = clean(detail.code ?? reason),
      type = clean(detail.type),
      msg = clean(detail.message ?? (typeof root.error === 'string' ? root.error : undefined));
    const tag = `${code ?? ''} ${type ?? ''} ${msg ?? ''}`;
    const permanent =
      /insufficient_quota|spend_limit|usage_limit_exceeded|invalid_api_key|authentication|permission_denied|model_not_found|billing|余额不足|额度不足/i.test(
        tag,
      );
    const length =
      status === 413 || reason === 'length' ||
      /max_output_tokens|length_limit|context_length_exceeded|maximum context length|too_many_tokens/i.test(tag);
    const rateLimited = status === 429 || /rate[_ -]?limit|too_many_requests|限流|请求过于频繁/i.test(tag);
    const httpTemporary = status !== undefined && [408, 409, 429, 500, 502, 503, 504].includes(status);
    const invalid = /invalid_request_error|unsupported_parameter|invalid_parameter|invalid_argument/i.test(tag);
    const fatal =
      permanent || (!length && !rateLimited && (invalid || (status !== undefined && status >= 400 && status < 500 && !httpTemporary)));
    const retryable = !fatal && (length || rateLimited || httpTemporary || status === undefined || status === 200);
    const category = fatal ? 'configuration' : length ? 'content' : rateLimited ? 'rate-limit' : 'service';
    const cooldownMs =
      diagnostics.retryAfterMs && diagnostics.retryAfterMs > 0
        ? Math.max(1000, diagnostics.retryAfterMs)
        : rateLimited
          ? 30000
          : 5000;
    if (retryable && !length) coolModel(connection.endpoint.baseUrl, cooldownMs);
    report({
      ...(status !== undefined ? { status } : {}),
      code,
      type,
      message: msg ?? fallback,
      category,
      timings: { totalMs: elapsed() },
    });
    const text = [
      fallback,
      code ? `错误码：${code}` : '',
      msg ?? '',
      diagnostics.requestId ? `请求标识：${diagnostics.requestId}` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return new TranslationError(
      text,
      retryable,
      fatal,
      diagnostics.retryAfterMs ?? 0,
      length ? 'length' : retryable ? 'service' : 'none',
      diagnostics,
    );
  };

  const missingContent = (message: string) => {
    report({ timings: { totalMs: elapsed() } });
    return new TranslationError(message, true, false, 0, 'content', diagnostics);
  };

  const thinkingMode = connection.view.runtime.translation?.thinking ?? 'off';
  const translateRoute = connection.view.features.find((f) => f.feature === 'translate');
  const plan = translationReasoningPlan(connection.endpoint.protocol, connection.model, {
    presetId: connection.endpoint.presetId,
    baseUrl: base,
    mode: thinkingMode,
    routeReasoning: translateRoute?.reasoning,
  });
  const limit = translationOutputLimit(connection.model, connection.view.runtime.maxOutputTokens, plan.reservesThinking);
  if (
    thinkingMode === 'follow' &&
    connection.model.reasoning.kind === 'budget' &&
    plan.applied &&
    Number.isInteger(Number(plan.applied)) &&
    Number(plan.applied) >= limit
  ) {
    throw new TranslationError('思考预算必须小于本次最大输出。', false, true);
  }

  const capKey = `${base}\u0000${connection.endpoint.protocol}\u0000${connection.model.modelId}`;
  let skipAutoThinking = unsupportedThinkingEndpoints.has(capKey);
  const buildBody = (omitThinking: boolean) => {
    const thinking = omitThinking ? {} : plan.body;
    return responses
      ? {
          model: connection.model.modelId,
          stream: true,
          store: false,
          // Task UUID stays stable across chunks, concurrent requests, pause/resume and retries.
          prompt_cache_key: context.sessionId,
          instructions: messages
            .filter((m) => m.role === 'system')
            .map((m) => m.content)
            .join('\n'),
          input: messages
            .filter((m) => m.role === 'user')
            .map((m) => ({ role: 'user', content: [{ type: 'input_text', text: m.content }] })),
          max_output_tokens: limit,
          ...thinking,
        }
      : {
          model: connection.model.modelId,
          messages,
          stream: true,
          ...thinking,
          ...chatRequestOptions(connection.endpoint.presetId, limit, context.sessionId),
        };
  };

  report({
    thinkingApplied: skipAutoThinking ? 'fallback-omitted' : plan.applied,
    ...(skipAutoThinking ? { thinkingFallback: true } : {}),
  });

  const post = (omitThinking: boolean) =>
    transport(() =>
      fetch(url, {
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        signal: combined,
        headers: {
          'Content-Type': 'application/json',
          ...(connection.key ? { Authorization: `Bearer ${connection.key}` } : {}),
        },
        body: JSON.stringify(buildBody(omitThinking)),
      }),
    );

  const readBoundedFrom = async (res: Response, max: number) => {
    if (!res.body) return '';
    const reader = res.body.getReader(),
      decoder = new TextDecoder();
    let raw = '';
    try {
      while (raw.length < max) {
        const { done, value } = await transport(() => reader.read());
        if (done) break;
        resetIdle();
        raw += decoder.decode(value, { stream: true });
      }
      return (raw + decoder.decode()).slice(0, max);
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  };

  try {
    resetIdle();
    let response = await post(skipAutoThinking);
    resetIdle();

    if (!response.ok && plan.autoGenerated && !skipAutoThinking && Object.keys(plan.body).length > 0) {
      const rawErr = await readBoundedFrom(response, 16384);
      let parsedErr: unknown;
      try {
        parsedErr = JSON.parse(rawErr);
      } catch {
        parsedErr = { error: rawErr };
      }
      if (isThinkingParamRejection(response.status, parsedErr, connection.key)) {
        if (unsupportedThinkingEndpoints.size >= 256) unsupportedThinkingEndpoints.clear();
        unsupportedThinkingEndpoints.add(capKey);
        skipAutoThinking = true;
        report({ thinkingApplied: 'fallback-omitted', thinkingFallback: true });
        resetIdle();
        response = await post(true);
        resetIdle();
      } else {
        const header = response.headers.get('retry-after');
        const retryAfter = header ? (/^\d+(\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()) : 0;
        report({
          status: response.status,
          requestId: clean(
            response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? response.headers.get('cf-ray'),
          ),
          retryAfterMs: Number.isFinite(retryAfter) ? Math.max(0, Math.min(retryAfter, 2147483647)) : 0,
          timings: { headersMs: elapsed() },
        });
        throw failure(parsedErr, `模型接口返回 HTTP ${response.status}。`, response.status);
      }
    }

    const header = response.headers.get('retry-after');
    const retryAfter = header ? (/^\d+(\.\d+)?$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()) : 0;
    report({
      status: response.status,
      requestId: clean(
        response.headers.get('x-request-id') ?? response.headers.get('request-id') ?? response.headers.get('cf-ray'),
      ),
      retryAfterMs: Number.isFinite(retryAfter) ? Math.max(0, Math.min(retryAfter, 2147483647)) : 0,
      timings: { headersMs: elapsed() },
    });

    if (!response.ok) {
      const raw = await readBoundedFrom(response, 16384);
      let detail: unknown;
      try {
        detail = JSON.parse(raw);
      } catch {
        detail = {};
      }
      throw failure(detail, `模型接口返回 HTTP ${response.status}。`, response.status);
    }
    if (!response.body) throw missingContent('模型接口没有返回正文。');

    const recordUsage = (rawUsage: unknown) => {
      const parsed = parseUsage(rawUsage);
      if (parsed) report({ usage: parsed });
    };

    if (!response.headers.get('content-type')?.includes('text/event-stream')) {
      const raw = await readBoundedFrom(response, 2_000_000);
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw missingContent('模型响应不是有效 JSON。');
      }
      if (!data || typeof data !== 'object') throw missingContent('模型未返回译文。');
      if (data.error || data.status === 'failed') throw failure(data, '模型接口报告请求失败。');
      recordUsage(data.usage);
      const text = responses ? responseText(data) : data?.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text) throw missingContent('模型未返回译文。');
      const nowMs = elapsed();
      report({ timings: { firstEventMs: nowMs, firstContentMs: nowMs } });
      await onText(text);
      report({ timings: { totalMs: elapsed() } });
      if (responses ? data.status !== 'completed' : data?.choices?.[0]?.finish_reason !== 'stop')
        throw failure(
          data,
          '模型输出未正常完成，部分结果已保留。',
          undefined,
          data.incomplete_details?.reason ?? data?.choices?.[0]?.finish_reason,
        );
      return;
    }

    const reader = response.body.getReader(),
      decoder = new TextDecoder();
    let buffer = '',
      finished = false,
      finishReason: string | undefined,
      bytes = 0,
      received = '';
    let sawFirstEvent = false,
      sawFirstReasoning = false,
      sawFirstContent = false;
    const seenSequences = new Set<number>();

    const noteReasoning = () => {
      if (!sawFirstReasoning) {
        sawFirstReasoning = true;
        report({ timings: { firstReasoningMs: elapsed() } });
      }
    };
    const emit = async (text: string) => {
      if (!text) return;
      if (!sawFirstContent) {
        sawFirstContent = true;
        report({ timings: { firstContentMs: elapsed() } });
      }
      received += text;
      await onText(text);
    };
    const reconcile = async (body: ResponseBody) => {
      if (body.usage) recordUsage(body.usage);
      const text = responseText(body);
      if (!text || text === received) return;
      if (text.startsWith(received)) await emit(text.slice(received.length));
      else
        throw new TranslationError(
          '接口的最终输出与流式内容不一致，已保留收到的内容。',
          true,
          false,
          0,
          'content',
          diagnostics,
        );
    };
    const event = async (block: string) => {
      const data = block
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trimStart())
        .join('\n');
      if (!data) return;
      if (!sawFirstEvent) {
        sawFirstEvent = true;
        report({ timings: { firstEventMs: elapsed() } });
      }
      if (data === '[DONE]') {
        if (!responses) finished = true;
        return;
      }
      let obj;
      try {
        obj = JSON.parse(data);
      } catch {
        throw missingContent('流式响应格式无效，已接收内容仍会保留。');
      }
      if (responses) {
        if (typeof obj.sequence_number === 'number') {
          if (seenSequences.has(obj.sequence_number)) return;
          seenSequences.add(obj.sequence_number);
        }
        if (obj.response?.id) report({ responseId: clean(obj.response.id) });
        if (
          (obj.type === 'response.reasoning_summary_text.delta' || obj.type === 'response.reasoning_text.delta') &&
          obj.delta
        ) {
          noteReasoning();
        } else if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
          await emit(obj.delta);
        } else if (obj.type === 'response.completed') {
          await reconcile(obj.response ?? {});
          if (obj.response?.status && obj.response.status !== 'completed') throw failure(obj, 'Responses 任务未完成。');
          finished = true;
        } else if (obj.type === 'response.incomplete') {
          await reconcile(obj.response ?? {});
          throw failure(obj, '模型输出未完成，部分结果已保留。', undefined, obj.response?.incomplete_details?.reason);
        } else if (obj.type === 'response.failed' || obj.type === 'error' || obj.error) {
          throw failure(obj, 'Responses 接口报告请求失败，已接收内容仍会保留。');
        } else if (obj.type === 'response.refusal.delta') {
          throw missingContent('模型没有返回这一段的译文。');
        }
      } else {
        if (obj.error) throw failure(obj, '模型接口报告请求失败。');
        if (obj.usage) recordUsage(obj.usage);
        const c = obj.choices?.[0];
        if (typeof c?.delta?.reasoning_content === 'string' && c.delta.reasoning_content) noteReasoning();
        if (typeof c?.delta?.reasoning === 'string' && c.delta.reasoning) noteReasoning();
        if (typeof c?.delta?.content === 'string' && c.delta.content) await emit(c.delta.content);
        if (c?.finish_reason) finishReason = c.finish_reason;
      }
    };

    try {
      while (!finished) {
        const { done, value } = await transport(() => reader.read());
        if (done) break;
        resetIdle();
        bytes += value.length;
        if (bytes > 4_000_000) throw new TranslationError('模型返回内容过大。', false, true);
        buffer += decoder.decode(value, { stream: true });
        // Preserve a trailing CR across network chunks before normalizing CRLF.
        buffer = buffer.replace(/\r\n/g, '\n');
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          await event(block);
        }
        if (buffer.length > 1_000_000) throw new TranslationError('流式响应帧过大。', false, true);
      }
      buffer += decoder.decode();
      if (buffer.trim()) await event(buffer);
      report({ timings: { totalMs: elapsed() } });
      if (finishReason && finishReason !== 'stop')
        throw failure(
          {},
          '模型输出被截断或拒绝，部分结果已保留。',
          undefined,
          finishReason === 'length' ? 'max_output_tokens' : finishReason,
        );
      if (!finished && (responses || finishReason !== 'stop')) throw failure({}, '连接在模型完成前断开。');
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (context.tpmLimit && context.estimatedTokens && usage) {
      const actual = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);
      if (actual > 0) recordModelTokens(connection.endpoint.baseUrl, actual - context.estimatedTokens);
    }
  }
}
