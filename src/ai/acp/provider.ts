import type { Connection } from '../connection';
import type { ModelRequest } from '../model-request';
import type { Usage } from '../types';
import type { TranslationDiagnostics } from '@/contracts/translation';
import { hasImportOrigin } from '@/document/permissions';
import { safeDetail, TranslationError } from '@/translation/errors';
import { modelSlot, recordModelTokens } from '../limit';
import { assertLocalAcpUrl, isNativeAcpUrl } from './registry';
import { runAcpTurn } from './transport/http';
import { runNativeAcpTurn } from './transport/native';

async function execute(c: Connection, request: ModelRequest, signal: AbortSignal, stateless: boolean) {
  const baseUrl = assertLocalAcpUrl(c.endpoint.baseUrl);
  const native = isNativeAcpUrl(baseUrl);
  if (!(await hasImportOrigin(baseUrl))) {
    throw new TranslationError(
      native ? '请在模型设置中授予本机原生直连权限。' : '请先授予本机桥接地址访问权限。',
      false,
      true,
    );
  }
  signal.throwIfAborted();
  request.queueSignal?.throwIfAborted();
  const options = {
    baseUrl,
    modelId: c.model.modelId,
    reasoning: request.reasoning ?? c.model.defaultReasoning,
    stateless,
    timeoutSec: c.view.runtime.timeoutSec,
    request,
    signal,
  };
  return native ? runNativeAcpTurn(options) : runAcpTurn({ ...options, key: c.key });
}

export async function streamAcpModel(
  c: Connection,
  input: ModelRequest,
  signal: AbortSignal,
): Promise<Usage> {
  const queuedSignal = input.queueSignal ? AbortSignal.any([signal, input.queueSignal]) : signal;
  return modelSlot(c, queuedSignal, async () => {
    try {
      return await execute(c, input, signal, Boolean(input.outputSchema));
    } catch (error) {
      input.onRequestError?.(error);
      if (signal.aborted || error instanceof TranslationError) throw error;
      const message =
        safeDetail(error instanceof Error ? error.message : String(error), [c.key]) ??
        'Antigravity ACP 调用失败';
      throw new TranslationError(message, false, true);
    }
  });
}

export async function streamAcpTranslation(
  connection: Connection,
  messages: { role: 'system' | 'user'; content: string }[],
  signal: AbortSignal,
  onText: (text: string) => Promise<void>,
  context: {
    sessionId: string;
    estimatedTokens?: number;
    tpmLimit?: number;
    onDiagnostics?: (value: TranslationDiagnostics) => void;
  },
  slotRequestedAt: number,
): Promise<void> {
  const startedAt = performance.now();
  const slotWaitMs = Math.max(0, Math.round(startedAt - slotRequestedAt));
  const system = messages
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n');
  const userMessages = messages
    .filter((m) => m.role === 'user')
    .map((m) => ({ role: 'user' as const, text: m.content }));

  const thinkingMode = connection.view.runtime.translation?.thinking ?? 'off';
  const translateRoute = connection.view.features.find((f) => f.feature === 'translate');
  const followReasoning =
    translateRoute?.reasoning.kind === 'effort'
      ? translateRoute.reasoning.value
      : connection.model.defaultReasoning;
  const reasoning = thinkingMode === 'follow' ? followReasoning : 'low';

  let tail: Promise<void> = Promise.resolve();
  let callbackError: unknown;
  let firstContentMs: number | undefined;
  let usage: Usage | undefined;

  const request: ModelRequest = {
    sessionId: `${context.sessionId}:${crypto.randomUUID()}`,
    system,
    messages: userMessages,
    onText: (delta) => {
      if (firstContentMs === undefined) {
        firstContentMs = Math.max(0, Math.round(performance.now() - startedAt));
      }
      tail = tail.then(async () => {
        if (!callbackError) {
          try {
            await onText(delta);
          } catch (err) {
            callbackError = err;
          }
        }
      });
    },
    onUsage: (u) => {
      usage = u;
    },
  };

  try {
    usage = await execute(connection, { ...request, reasoning }, signal, true);
    const actual = (usage.input ?? 0) + (usage.output ?? 0);
    if (actual > 0 && context.tpmLimit && context.estimatedTokens) {
      recordModelTokens(connection.endpoint.baseUrl, actual - context.estimatedTokens);
    }
    await tail;
    if (callbackError) throw callbackError;
    context.onDiagnostics?.({
      timings: {
        slotWaitMs,
        ...(firstContentMs !== undefined ? { firstEventMs: firstContentMs, firstContentMs } : {}),
        totalMs: Math.max(0, Math.round(performance.now() - startedAt)),
      },
      ...(usage
        ? {
            usage: {
              inputTokens: usage.input,
              outputTokens: usage.output,
              cachedTokens: usage.cached,
              reasoningTokens: usage.reasoning,
            },
          }
        : {}),
      thinkingApplied: reasoning ?? 'default',
    });
  } catch (error) {
    if (signal.aborted || error instanceof TranslationError) throw error;
    const message =
      safeDetail(error instanceof Error ? error.message : String(error), [connection.key]) ??
      'Antigravity ACP 翻译失败';
    const permanent =
      /无法确认所选模型|密钥无效|尚未登录|仅支持本机|仅支持原生|未检测到本机|尚未获得本机|访问权限/i.test(
        message,
      );
    throw new TranslationError(
      message,
      !permanent,
      permanent,
      permanent ? 0 : 5000,
      permanent ? 'none' : 'service',
    );
  }
}
