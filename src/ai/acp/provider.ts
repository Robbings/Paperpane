import type { Connection } from '../connection';
import type { ModelRequest } from '../model-request';
import type { Usage } from '../types';
import type { TranslationDiagnostics } from '@/contracts/translation';
import { hasImportOrigin } from '@/document/permissions';
import { safeDetail, TranslationError } from '@/translation/errors';
import { modelSlot } from '../limit';
import { assertLocalAcpUrl, isNativeAcpUrl, runAcpTurn } from './transport/http';
import { runNativeAcpTurn } from './transport/native';

export async function streamAcpModel(
  c: Connection,
  input: ModelRequest,
  signal: AbortSignal,
): Promise<Usage> {
  const queuedSignal = input.queueSignal ? AbortSignal.any([signal, input.queueSignal]) : signal;
  return modelSlot(c, queuedSignal, async () => {
    try {
      const base = assertLocalAcpUrl(c.endpoint.baseUrl);
      const nativeMode = isNativeAcpUrl(base);
      if (!(await hasImportOrigin(nativeMode ? base : `${base}/acp/turn`))) {
        throw new Error(
          nativeMode
            ? '请在模型设置中保存并授予本机原生直连（Native Messaging）权限。'
            : '请在模型设置中保存并授予本机 ACP 桥接地址访问权限。',
        );
      }
      signal.throwIfAborted();
      queuedSignal.throwIfAborted();
      if (nativeMode) {
        return await runNativeAcpTurn({
          baseUrl: base,
          modelId: c.model.modelId,
          reasoning: input.reasoning ?? c.model.defaultReasoning,
          stateless: Boolean(input.outputSchema),
          timeoutSec: c.view.runtime.timeoutSec,
          request: input,
          signal,
        });
      }
      return await runAcpTurn({
        baseUrl: base,
        key: c.key,
        modelId: c.model.modelId,
        reasoning: input.reasoning ?? c.model.defaultReasoning,
        stateless: Boolean(input.outputSchema),
        timeoutSec: c.view.runtime.timeoutSec,
        request: input,
        signal,
      });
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
    onDiagnostics?: (value: TranslationDiagnostics) => void;
  },
  slotRequestedAt: number,
): Promise<void> {
  const startedAt = performance.now();
  const slotWaitMs = Math.max(0, Math.round(startedAt - slotRequestedAt));
  const base = assertLocalAcpUrl(connection.endpoint.baseUrl);
  const nativeMode = isNativeAcpUrl(base);
  if (!(await hasImportOrigin(nativeMode ? base : `${base}/acp/turn`))) {
    throw new TranslationError(
      nativeMode
        ? '请在模型设置中保存并授予本机原生直连（Native Messaging）权限。'
        : '请在模型设置中保存并授予本机 ACP 桥接地址访问权限。',
      false,
      true,
    );
  }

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
    usage = nativeMode
      ? await runNativeAcpTurn({
          baseUrl: base,
          modelId: connection.model.modelId,
          reasoning,
          stateless: true,
          timeoutSec: connection.view.runtime.timeoutSec,
          signal,
          request,
        })
      : await runAcpTurn({
          baseUrl: base,
          key: connection.key,
          modelId: connection.model.modelId,
          reasoning,
          stateless: true,
          timeoutSec: connection.view.runtime.timeoutSec,
          signal,
          request,
        });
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
    const permanent = /密钥无效|尚未登录|仅支持本机|仅支持原生|未检测到本机|尚未获得本机|访问权限/i.test(message);
    throw new TranslationError(message, !permanent, permanent, permanent ? 0 : 5000, permanent ? 'none' : 'service');
  }
}
