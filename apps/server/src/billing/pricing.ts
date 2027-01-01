import type { BillingMode, StageUsage } from "@bna/shared";

/**
 * USD per 1,000,000 tokens (equals micro-USD per 1 token!).
 * Example: $3.00 / 1M input tokens = 3 micro-USD per input token.
 * Using integer micro-USD avoids floating-point rounding drift in billing ledgers.
 */
export interface ModelRate {
  /** Micro-USD per 1 input token (= USD per 1M input tokens). */
  inputPerMillionUsd: number;
  /** Micro-USD per 1 output token (= USD per 1M output tokens). */
  outputPerMillionUsd: number;
}

interface PricingPattern {
  match: RegExp;
  rate: ModelRate;
}

/**
 * Reference Bedrock / Anthropic on-demand rates (USD per 1M tokens).
 * Override or extend via BNA_MODEL_PRICING_JSON if AWS adjusts rates or you use custom models.
 */
const DEFAULT_RATES: PricingPattern[] = [
  // Claude Opus family ($15 in / $75 out per 1M tokens)
  { match: /claude.*opus/i, rate: { inputPerMillionUsd: 15, outputPerMillionUsd: 75 } },
  // Claude Sonnet family ($3 in / $15 out per 1M tokens)
  { match: /claude.*sonnet/i, rate: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 } },
  // Claude Haiku 4.5 / 3.5 family ($0.80 in / $4.00 out per 1M tokens; Haiku 4.5 $1/$5)
  { match: /claude-haiku-4|claude.*haiku.*4-5/i, rate: { inputPerMillionUsd: 1, outputPerMillionUsd: 5 } },
  { match: /claude.*haiku/i, rate: { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4 } },
  // Amazon Nova models
  { match: /nova-pro/i, rate: { inputPerMillionUsd: 0.8, outputPerMillionUsd: 3.2 } },
  { match: /nova-lite/i, rate: { inputPerMillionUsd: 0.06, outputPerMillionUsd: 0.24 } },
  { match: /nova-micro/i, rate: { inputPerMillionUsd: 0.035, outputPerMillionUsd: 0.14 } },
  // Amazon Titan Text Embeddings V2 ($0.02 / 1M input tokens)
  { match: /titan-embed-text-v2/i, rate: { inputPerMillionUsd: 0.02, outputPerMillionUsd: 0 } },
  // Local / self-hosted models (zero API COGS by default)
  { match: /^(llama|mistral|qwen|gemma|phi)/i, rate: { inputPerMillionUsd: 0, outputPerMillionUsd: 0 } },
];

const FALLBACK_RATE: ModelRate = { inputPerMillionUsd: 3, outputPerMillionUsd: 15 };

export function lookupModelRate(model?: string): ModelRate {
  if (!model) return { inputPerMillionUsd: 0, outputPerMillionUsd: 0 };
  for (const entry of DEFAULT_RATES) {
    if (entry.match.test(model)) return entry.rate;
  }
  return FALLBACK_RATE;
}

/**
 * Calculate exact COGS in integer micro-USD (1_000_000 micro-USD = $1.00).
 * Accounts for AWS Bedrock Prompt Caching rates:
 * - cacheReadInputTokens billed at 0.10x input rate (90% discount)
 * - cacheWriteInputTokens billed at 1.25x input rate (5-min TTL)
 */
export function calculateStageCogsMicroUsd(stage?: StageUsage): number {
  if (!stage) return 0;
  const rate = lookupModelRate(stage.model);
  const cacheRead = stage.cacheReadInputTokens ?? 0;
  const cacheWrite = stage.cacheWriteInputTokens ?? 0;
  const raw =
    stage.inputTokens * rate.inputPerMillionUsd +
    cacheRead * rate.inputPerMillionUsd * 0.1 +
    cacheWrite * rate.inputPerMillionUsd * 1.25 +
    stage.outputTokens * rate.outputPerMillionUsd;
  return Math.round(raw);
}

export interface ClientBillingPolicy {
  billingMode: BillingMode;
  markupMultiplier: number;
  baseFeePerTurnMicroUsd: number;
}

export function calculateBillableMicroUsd(
  cogsMicroUsd: number,
  policy: ClientBillingPolicy,
): number {
  if (policy.billingMode === "per_turn") {
    return policy.baseFeePerTurnMicroUsd;
  }
  return Math.round(cogsMicroUsd * policy.markupMultiplier) + policy.baseFeePerTurnMicroUsd;
}

export function microUsdToUsd(microUsd: number): number {
  return Number((microUsd / 1_000_000).toFixed(6));
}
