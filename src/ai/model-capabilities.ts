import { agentFor, assertLocalAcpUrl } from './acp/registry.ts';
import { observedWindow } from './acp/capabilities.ts';
import type { Connection } from './connection';
import { providerBrand } from "./model-providers.ts";
import type {
  ModelConfigView,
  Protocol,
  ReasoningChoice,
} from "../ui/settings/types";

export const UNKNOWN_CONTEXT = 8192;

const EFFORT_PRIORITY = [
  "off",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "default",
] as const;

export function inferProviderBrand(
  presetId?: string,
  baseUrl?: string,
): string | undefined {
  const explicit = providerBrand(presetId)?.id;
  if (explicit) return explicit;
  if (!baseUrl) return undefined;
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    if (host === "api.deepseek.com" || host.endsWith(".deepseek.com"))
      return "deepseek";
    if (host.includes("dashscope") && host.endsWith(".aliyuncs.com"))
      return "alibaba";
    if (host === "open.bigmodel.cn" || host === "api.z.ai") return "zhipuai";
    if (host === "api.moonshot.cn" || host === "api.moonshot.ai")
      return "moonshotai";
    if (host.endsWith(".volces.com")) return "volcengine";
    if (host === "openrouter.ai" || host.endsWith(".openrouter.ai"))
      return "openrouter";
    if (host === "api.siliconflow.cn" || host === "api.siliconflow.com")
      return "siliconflow";
    if (host === "api.groq.com") return "groq";
    if (host === "api.x.ai") return "xai";
    if (host === "api.mistral.ai") return "mistral";
    if (host === "api.stepfun.com") return "stepfun";
    if (host === "api.openai.com") return "openai";
    if (host === "api.anthropic.com") return "anthropic";
    if (host === "generativelanguage.googleapis.com") return "google";
  } catch {
    /* Invalid or incomplete URLs fall back to generic protocol handling. */
  }
  return undefined;
}

export function lowestEffort(values: readonly string[]): string | undefined {
  for (const candidate of EFFORT_PRIORITY) {
    if (values.includes(candidate)) return candidate;
  }
  return values[0];
}

export function requestBudget(c: Connection) {
  const agent = agentFor(c.endpoint.protocol);
  const requested = agent ? undefined : c.view.runtime.maxOutputTokens;
  const measured = agent && observedWindow(assertLocalAcpUrl(c.endpoint.baseUrl), c.model.modelId);
  const window = measured && !c.model.overrides?.includes('contextWindow')
    ? Math.min(measured, c.model.inputLimit ?? Infinity)
    : contextLimit(c.model);
  return { window, requested, agentManaged: !!agent };
}

export function contextLimit(m: ModelConfigView) {
  return Math.min(m.contextWindow ?? UNKNOWN_CONTEXT, m.inputLimit ?? Infinity);
}

/** Reserve enough room for any configured thinking budget; transport may use less. */
export function outputLimit(
  m: ModelConfigView,
  requested?: number | null,
  window = contextLimit(m),
) {
  const fallback =
    m.reasoning.kind === "budget"
      ? m.reasoning.maxTokens + 4096
      : Math.min(8192, Math.floor(window / 4));
  return Math.max(
    1,
    Math.min(
      requested ?? fallback,
      m.maxOutputTokens ?? Infinity,
      Math.floor(window / 2),
    ),
  );
}

/** Output token limit tailored for translation: avoids reserving huge unused thinking budgets when thinking is disabled. */
export function translationOutputLimit(
  m: ModelConfigView,
  requested?: number | null,
  reservesThinking = false,
  window = contextLimit(m),
) {
  if (reservesThinking) return outputLimit(m, requested, window);
  const fallback = Math.min(8192, Math.max(512, Math.floor(window * 0.35)));
  return Math.max(
    1,
    Math.min(
      requested ?? fallback,
      m.maxOutputTokens ?? Infinity,
      Math.floor(window / 2),
    ),
  );
}

export function reasoningValues(m: ModelConfigView): readonly string[] {
  return m.reasoning.kind === "effort"
    ? m.reasoning.values
    : m.reasoning.kind === "budget"
      ? m.reasoning.presets.map(String)
      : m.reasoning.kind === "toggle"
        ? ["off", "on"]
        : [];
}

export function modelProblems(m: ModelConfigView): string[] {
  const errors: string[] = [];
  for (const [name, value] of [
    ["上下文", m.contextWindow],
    ["输入上限", m.inputLimit],
    ["输出上限", m.maxOutputTokens],
  ] as const)
    if (
      value !== undefined &&
      (!Number.isInteger(value) || value < 1 || value > 10_000_000)
    )
      errors.push(`${name}须为 1–10000000 的整数。`);
  if (!m.modelId.trim()) errors.push("请填写请求模型 ID。");
  if (
    m.reasoning.kind === "effort" &&
    (!m.reasoning.values.length || m.reasoning.values.some((v) => !v.trim()))
  )
    errors.push("请填写可用思考档位。");
  if (m.reasoning.kind === "budget") {
    const r = m.reasoning;
    if (
      !Number.isInteger(r.minTokens) ||
      !Number.isInteger(r.maxTokens) ||
      r.minTokens < 0 ||
      r.maxTokens < r.minTokens ||
      r.maxTokens > 10_000_000 ||
      !r.presets.length ||
      r.presets.some(
        (v) => !Number.isInteger(v) || v < r.minTokens || v > r.maxTokens,
      )
    )
      errors.push("思考预算与预设必须在有效范围内。");
  }
  if (m.defaultReasoning && !reasoningValues(m).includes(m.defaultReasoning))
    errors.push("默认思考设置不在可用选项中。");
  return errors;
}

export function reasoningBody(
  protocol: Protocol,
  m: ModelConfigView,
  value?: string,
  presetId?: string,
  baseUrl?: string,
): Record<string, unknown> {
  if (protocol === "antigravity-acp") return {};
  const effort = value ?? m.defaultReasoning;
  if (!effort) return {};
  const r = m.reasoning;
  if (r.kind === "effort" && !r.values.includes(effort))
    throw new Error("所选思考档位不受此模型支持。");
  if (
    r.kind === "budget" &&
    (!Number.isInteger(Number(effort)) ||
      Number(effort) < r.minTokens ||
      Number(effort) > r.maxTokens)
  )
    throw new Error("思考预算超出模型范围。");
  if (["none", "unknown", "auto"].includes(r.kind)) return {};
  if (r.kind === "toggle" && !["off", "on"].includes(effort))
    throw new Error("思考开关无效。");
  const brand = inferProviderBrand(presetId, baseUrl);
  const off = effort === "off" || effort === "none";
  if (protocol === "openai-chat" && brand === "openrouter") {
    return {
      reasoning:
        r.kind === "budget"
          ? Number(effort) > 0
            ? { max_tokens: Number(effort) }
            : { enabled: false }
          : r.kind === "toggle" || effort === "off"
            ? { enabled: effort === "on" }
            : { effort },
    };
  }
  if (
    protocol === "openai-chat" &&
    ["deepseek", "moonshotai", "zhipuai", "volcengine"].includes(brand ?? "")
  ) {
    if (r.kind === "toggle")
      return { thinking: { type: effort === "on" ? "enabled" : "disabled" } };
    if (off || (r.kind === "budget" && Number(effort) === 0))
      return { thinking: { type: "disabled" } };
  }
  if (
    protocol === "openai-chat" &&
    (brand === "alibaba" || brand === "siliconflow")
  ) {
    if (r.kind === "budget")
      return Number(effort) > 0
        ? { enable_thinking: true, thinking_budget: Number(effort) }
        : { enable_thinking: false };
    if (r.kind === "toggle") return { enable_thinking: effort === "on" };
    if (off) return { enable_thinking: false };
  }
  if (
    (protocol === "openai-responses" || protocol === "openai-chat") &&
    r.kind === "budget"
  )
    throw new Error(
      "此 API 格式不支持数值思考预算，请选择服务商支持的档位或切换格式。",
    );
  if (
    (protocol === "openai-responses" || protocol === "openai-chat") &&
    r.kind === "toggle" &&
    effort === "on"
  )
    return {};
  if (protocol === "openai-responses")
    return { reasoning: { effort: effort === "off" ? "none" : effort } };
  if (protocol === "openai-chat")
    return { reasoning_effort: effort === "off" ? "none" : effort };
  if (protocol === "anthropic")
    return r.kind === "budget"
      ? {
          thinking: {
            type: Number(effort) > 0 ? "enabled" : "disabled",
            ...(Number(effort) > 0 ? { budget_tokens: Number(effort) } : {}),
          },
        }
      : r.kind === "toggle" || off
        ? { thinking: { type: effort === "on" ? "adaptive" : "disabled" } }
        : { thinking: { type: "adaptive" }, output_config: { effort } };
  return {
    thinkingConfig:
      r.kind === "budget"
        ? { thinkingBudget: Number(effort) }
        : r.kind === "toggle" || off
          ? { thinkingBudget: effort === "on" ? -1 : 0 }
          : { thinkingLevel: effort },
  };
}

export interface TranslationReasoningPlan {
  body: Record<string, unknown>;
  applied: string;
  reservesThinking: boolean;
  autoGenerated: boolean;
}

/**
 * Computes thinking parameters specifically for translation.
 * By default (`mode === 'off'`), disables thinking when supported by the provider/model,
 * or selects the lowest supported effort/budget when thinking cannot be turned off,
 * without touching the model's discussion/research `defaultReasoning`.
 */
export function translationReasoningPlan(
  protocol: Protocol,
  m: ModelConfigView,
  options: {
    presetId?: string;
    baseUrl?: string;
    mode?: "off" | "follow";
    routeReasoning?: ReasoningChoice;
  } = {},
): TranslationReasoningPlan {
  const { presetId, baseUrl, mode = "off", routeReasoning } = options;
  if (protocol === "antigravity-acp") {
    return { body: {}, applied: "none", reservesThinking: false, autoGenerated: false };
  }
  const r = m.reasoning;
  if (mode === "follow") {
    const explicit =
      routeReasoning?.kind === "effort"
        ? routeReasoning.value
        : routeReasoning?.kind === "budget"
          ? String(routeReasoning.tokens)
          : m.defaultReasoning;
    const body = reasoningBody(protocol, m, explicit, presetId, baseUrl);
    const disabled =
      explicit === "off" ||
      explicit === "none" ||
      r.kind === "none" ||
      (r.kind === "budget" && explicit !== undefined && Number(explicit) === 0);
    return {
      body,
      applied: explicit ?? (r.kind === "none" ? "none" : "model-default"),
      reservesThinking: !disabled && r.kind !== "unknown",
      autoGenerated: false,
    };
  }

  if (r.kind === "none") {
    return { body: {}, applied: "none", reservesThinking: false, autoGenerated: false };
  }
  if (r.kind === "auto") {
    return { body: {}, applied: "auto", reservesThinking: true, autoGenerated: false };
  }
  const brand = inferProviderBrand(presetId, baseUrl);
  const modelId = m.modelId.trim();
  if (r.kind === "unknown") {
    if (
      protocol === "openai-chat" &&
      brand === "deepseek" &&
      /^deepseek-(?:v4|flash|v3\.2)/i.test(modelId) &&
      !/reasoner|\br1\b/i.test(modelId)
    ) {
      return {
        body: { thinking: { type: "disabled" } },
        applied: "off",
        reservesThinking: false,
        autoGenerated: true,
      };
    }
    return { body: {}, applied: "unknown", reservesThinking: false, autoGenerated: false };
  }

  if (r.kind === "toggle") {
    const body = reasoningBody(protocol, m, "off", presetId, baseUrl);
    return {
      body,
      applied: "off",
      reservesThinking: false,
      autoGenerated: Object.keys(body).length > 0,
    };
  }

  if (r.kind === "budget") {
    if (protocol === "openai-chat") {
      if (brand === "alibaba" || brand === "siliconflow") {
        return {
          body: { enable_thinking: false },
          applied: "off",
          reservesThinking: false,
          autoGenerated: true,
        };
      }
      if (brand === "openrouter") {
        return r.minTokens === 0
          ? {
              body: { reasoning: { enabled: false } },
              applied: "off",
              reservesThinking: false,
              autoGenerated: true,
            }
          : {
              body: { reasoning: { max_tokens: r.minTokens } },
              applied: String(r.minTokens),
              reservesThinking: true,
              autoGenerated: true,
            };
      }
      if (
        brand &&
        ["deepseek", "moonshotai", "zhipuai", "volcengine"].includes(brand) &&
        r.minTokens === 0
      ) {
        return {
          body: { thinking: { type: "disabled" } },
          applied: "off",
          reservesThinking: false,
          autoGenerated: true,
        };
      }
      return { body: {}, applied: "none", reservesThinking: false, autoGenerated: false };
    }
    if (protocol === "openai-responses") {
      return { body: {}, applied: "none", reservesThinking: false, autoGenerated: false };
    }
    if (protocol === "anthropic") {
      return r.minTokens === 0
        ? {
            body: { thinking: { type: "disabled" } },
            applied: "off",
            reservesThinking: false,
            autoGenerated: true,
          }
        : {
            body: { thinking: { type: "enabled", budget_tokens: r.minTokens } },
            applied: String(r.minTokens),
            reservesThinking: true,
            autoGenerated: true,
          };
    }
    return {
      body: { thinkingConfig: { thinkingBudget: r.minTokens } },
      applied: r.minTokens === 0 ? "off" : String(r.minTokens),
      reservesThinking: r.minTokens > 0,
      autoGenerated: true,
    };
  }

  if (r.kind !== "effort") {
    return { body: {}, applied: "none", reservesThinking: false, autoGenerated: false };
  }
  if (
    protocol === "openai-chat" &&
    brand &&
    ["deepseek", "moonshotai", "zhipuai"].includes(brand)
  ) {
    return {
      body: { thinking: { type: "disabled" } },
      applied: "off",
      reservesThinking: false,
      autoGenerated: true,
    };
  }
  if (protocol === "openai-responses" && brand === "deepseek") {
    return {
      body: { reasoning: { effort: "none" } },
      applied: "none",
      reservesThinking: false,
      autoGenerated: true,
    };
  }
  if (
    protocol === "openai-chat" &&
    (brand === "alibaba" || brand === "siliconflow")
  ) {
    if (
      r.values.includes("off") ||
      r.values.includes("none") ||
      /^(?:qwen3|qwen\/qwen3|deepseek-v[34]|deepseek-ai\/deepseek-v[34]|glm-[45]|zai-org\/glm-[45])/i.test(
        modelId,
      )
    ) {
      return {
        body: { enable_thinking: false },
        applied: "off",
        reservesThinking: false,
        autoGenerated: true,
      };
    }
  }
  if (protocol === "openai-chat" && brand === "volcengine") {
    if (r.values.includes("off") || r.values.includes("none")) {
      return {
        body: { thinking: { type: "disabled" } },
        applied: "off",
        reservesThinking: false,
        autoGenerated: true,
      };
    }
  }
  const lowest = lowestEffort(r.values);
  if (!lowest) {
    return { body: {}, applied: "none", reservesThinking: false, autoGenerated: false };
  }
  const offLike = lowest === "off" || lowest === "none";
  const body = reasoningBody(
    protocol,
    { ...m, reasoning: { kind: "effort", values: [lowest, ...r.values] } },
    lowest,
    presetId,
    baseUrl,
  );
  return {
    body,
    applied: lowest,
    reservesThinking: !offLike,
    autoGenerated: Object.keys(body).length > 0,
  };
}
