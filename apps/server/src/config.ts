import { parseApiKeysEnv, type AuthConfig } from "./auth.js";
import { JsonlUsageStore, type UsageStore } from "./billing/store.js";
import {
  StripeMeterReporter,
  type StripeMeterValueMode,
} from "./billing/stripe.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import { AnthropicProvider } from "./inference/anthropic.js";
import { BedrockProvider } from "./inference/bedrock.js";
import { OpenAICompatProvider } from "./inference/openai-compat.js";
import { BoundedProvider, Semaphore, type InferenceProvider } from "./inference/provider.js";

export interface Config {
  port: number;
  primaryModel: string;
  redTeamModel: string;
  provider: InferenceProvider;
  auth?: AuthConfig;
  usageStore?: UsageStore;
  stripeReporter?: StripeMeterReporter;
  chatStateStore?: AnonymousChatStateStore;
}

export function loadConfig(): Config {
  const kind = process.env.INFERENCE_PROVIDER ?? "anthropic";
  const sem = new Semaphore(Number(process.env.MAX_CONCURRENCY ?? "16"));

  let base: InferenceProvider;
  let primaryModel: string;
  let redTeamModel: string;

  if (kind === "local") {
    const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
    primaryModel = process.env.PRIMARY_MODEL || "llama3.1";
    redTeamModel = process.env.RED_TEAM_MODEL || "llama3.1";
    base = new OpenAICompatProvider(baseUrl, primaryModel);
  } else if (kind === "bedrock") {
    const region = process.env.AWS_REGION || process.env.BEDROCK_REGION || "us-east-1";
    primaryModel = process.env.PRIMARY_MODEL || "us.anthropic.claude-sonnet-4-6";
    redTeamModel = process.env.RED_TEAM_MODEL || "us.anthropic.claude-haiku-4-5-20251001-v1:0";
    base = new BedrockProvider(region, primaryModel);
  } else {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required when INFERENCE_PROVIDER=anthropic");
    primaryModel = process.env.PRIMARY_MODEL || "claude-sonnet-4-6";
    redTeamModel = process.env.RED_TEAM_MODEL || "claude-haiku-4-5-20251001";
    base = new AnthropicProvider(apiKey, primaryModel);
  }

  const apiKeys = parseApiKeysEnv(process.env.BNA_API_KEYS);
  const isProd = process.env.NODE_ENV === "production";
  const allowSidecar = process.env.BNA_ALLOW_UNAUTHENTICATED_SIDECAR === "true";
  const adminKey = process.env.BNA_ADMIN_KEY?.trim() || undefined;

  if (isProd && apiKeys.length === 0 && !allowSidecar) {
    throw new Error(
      "BNA_API_KEYS is required in production (or set BNA_ALLOW_UNAUTHENTICATED_SIDECAR=true for a private localhost sidecar)",
    );
  }

  const usageStorePath = process.env.BNA_USAGE_STORE_PATH?.trim() || "./data/usage.jsonl";
  const usageStore = new JsonlUsageStore(usageStorePath);

  let stripeReporter: StripeMeterReporter | undefined;
  const stripeKey = process.env.STRIPE_SECRET_KEY?.trim();
  if (stripeKey) {
    const mode = (process.env.STRIPE_METER_VALUE_MODE?.trim() || "turns") as StripeMeterValueMode;
    stripeReporter = new StripeMeterReporter({
      secretKey: stripeKey,
      meterEventName: process.env.STRIPE_METER_EVENT_NAME?.trim() || "bna_audited_turn",
      valueMode: mode,
    });
  }

  return {
    port: Number(process.env.PORT ?? "8080"),
    primaryModel,
    redTeamModel,
    provider: new BoundedProvider(base, sem),
    auth: {
      apiKeys,
      allowUnauthenticated: !isProd || allowSidecar,
      adminKey,
    },
    usageStore,
    stripeReporter,
  };
}
