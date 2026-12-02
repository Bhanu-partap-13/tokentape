import type { TokenUsage } from "./types.js";

export interface ModelRate {
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
}

const MODEL_RATES: Record<string, ModelRate> = {
  "claude-opus-4": { inputPerMillionUsd: 15, outputPerMillionUsd: 75 },
  "claude-sonnet-4": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  "claude-3-7-sonnet": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  "claude-3-5-sonnet": { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  "claude-3-5-haiku": { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4 },
  "gpt-4.1": { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
  "gpt-4.1-mini": { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 },
  "gpt-4o": { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
  "gpt-4o-mini": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  "o3-mini": { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 },
  "gemini-2.5-pro": { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
  "gemini-2.5-flash": { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  "gemini-2.0-flash": { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.4 },
};

const DEFAULT_RATE: ModelRate = { inputPerMillionUsd: 1.5, outputPerMillionUsd: 6 };

export function lookupModelRate(model?: string): ModelRate {
  if (!model) return DEFAULT_RATE;
  const lower = model.toLowerCase();
  for (const [prefix, rate] of Object.entries(MODEL_RATES)) {
    if (lower.startsWith(prefix)) return rate;
  }
  return DEFAULT_RATE;
}

export function estimateUsageCostUsd(usage?: TokenUsage): number {
  if (!usage) return 0;
  const rate = lookupModelRate(usage.model);
  const inputCost = (usage.inputTokens / 1_000_000) * rate.inputPerMillionUsd;
  const outputCost = (usage.outputTokens / 1_000_000) * rate.outputPerMillionUsd;
  return Number((inputCost + outputCost).toFixed(6));
}

export function extractTokenUsage(
  requestBody?: string,
  responseBody?: string,
  chunks?: readonly { data: string }[],
): TokenUsage | undefined {
  let model: string | undefined;
  if (requestBody) {
    try {
      const req = JSON.parse(requestBody) as { model?: string };
      if (typeof req.model === "string") model = req.model;
    } catch {
      // ignore non-JSON request bodies
    }
  }

  let inputTokens = 0;
  let outputTokens = 0;

  const inspectObject = (obj: Record<string, unknown>): void => {
    if (typeof obj.model === "string") model = obj.model;

    // OpenAI / Anthropic non-streaming or final chunk usage
    const usage = obj.usage as Record<string, unknown> | undefined;
    if (usage && typeof usage === "object") {
      if (typeof usage.prompt_tokens === "number") inputTokens = Math.max(inputTokens, usage.prompt_tokens);
      if (typeof usage.completion_tokens === "number") outputTokens = Math.max(outputTokens, usage.completion_tokens);
      if (typeof usage.input_tokens === "number") inputTokens = Math.max(inputTokens, usage.input_tokens);
      if (typeof usage.output_tokens === "number") outputTokens = Math.max(outputTokens, usage.output_tokens);
    }

    // Anthropic message_start nested message.usage
    const msg = obj.message as Record<string, unknown> | undefined;
    if (msg && typeof msg === "object") {
      if (typeof msg.model === "string") model = msg.model;
      const msgUsage = msg.usage as Record<string, unknown> | undefined;
      if (msgUsage && typeof msgUsage === "object") {
        if (typeof msgUsage.input_tokens === "number") inputTokens = Math.max(inputTokens, msgUsage.input_tokens);
        if (typeof msgUsage.output_tokens === "number") outputTokens = Math.max(outputTokens, msgUsage.output_tokens);
      }
    }

    // Gemini usageMetadata
    const meta = obj.usageMetadata as Record<string, unknown> | undefined;
    if (meta && typeof meta === "object") {
      if (typeof meta.promptTokenCount === "number") inputTokens = Math.max(inputTokens, meta.promptTokenCount);
      if (typeof meta.candidatesTokenCount === "number") outputTokens = Math.max(outputTokens, meta.candidatesTokenCount);
    }
  };

  if (responseBody) {
    try {
      const parsed = JSON.parse(responseBody) as Record<string, unknown>;
      if (parsed && typeof parsed === "object") inspectObject(parsed);
    } catch {
      // ignore
    }
  }

  if (chunks && chunks.length > 0) {
    const joined = chunks.map((c) => c.data).join("");
    for (const line of joined.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      try {
        const parsed = JSON.parse(payload) as Record<string, unknown>;
        if (parsed && typeof parsed === "object") inspectObject(parsed);
      } catch {
        // ignore partial lines
      }
    }
  }

  if (!model && inputTokens === 0 && outputTokens === 0) {
    return undefined;
  }

  return {
    model,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}
