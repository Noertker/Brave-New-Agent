import { SessionTemplate, resolveInheritedTemplate } from "@bna/shared";
import { AsyncReviewCoordinator } from "./async-reviewer.js";
import { parseApiKeysEnv, type AuthConfig } from "./auth.js";
import { DynamoUsageStore } from "./billing/dynamo-store.js";
import { JsonlUsageStore, type UsageStore } from "./billing/store.js";
import { DynamoControlPlaneStore, type ControlPlaneStore } from "./control-plane/dynamo-store.js";
import {
  StripeMeterReporter,
  type StripeMeterValueMode,
} from "./billing/stripe.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import { AnthropicProvider } from "./inference/anthropic.js";
import { BedrockProvider } from "./inference/bedrock.js";
import { BedrockEmbeddingProvider, type EmbeddingProvider } from "./inference/embeddings.js";
import { OpenAICompatProvider } from "./inference/openai-compat.js";
import { BoundedProvider, Semaphore, type InferenceProvider } from "./inference/provider.js";
import { AnonymousTopicClusterStore } from "./router/topic-clusters.js";

export type ModelTier = "testing" | "value" | "premium";

export interface Config {
  port: number;
  primaryModel: string;
  redTeamModel: string;
  provider: InferenceProvider;
  embeddingProvider?: EmbeddingProvider;
  auth?: AuthConfig;
  usageStore?: UsageStore;
  stripeReporter?: StripeMeterReporter;
  chatStateStore?: AnonymousChatStateStore;
  asyncReviewer?: AsyncReviewCoordinator;
  topicClusterStore?: AnonymousTopicClusterStore;
  alertWebhookUrl?: string;
  /** Private operator-supplied tenant templates loaded via BNA_CUSTOM_TEMPLATES JSON. */
  customTemplates?: Record<string, SessionTemplate>;
  /** Optional dynamic Control Plane store (DynamoDB) for zero-redeploy tenant & API key management. */
  controlPlaneStore?: ControlPlaneStore;
  /** Refresh interval in ms for control plane polling (default 30_000). */
  controlPlaneRefreshMs?: number;
}

/**
 * Parses BNA_CUSTOM_TEMPLATES JSON (an array of SessionTemplate objects) so private
 * tenant personas, checklists, and fallback messages stay outside the public OSS repo.
 */
export function parseCustomTemplatesEnv(raw?: string): Record<string, SessionTemplate> {
  if (!raw || !raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error("BNA_CUSTOM_TEMPLATES must be a JSON array of SessionTemplate objects");
  }
  const map: Record<string, SessionTemplate> = {};
  for (const item of parsed) {
    const rawTpl = item as Record<string, unknown>;
    // Allow custom templates with extendsTemplateId to omit redTeamSystem (inherits base auditor verbatim)
    const normalized =
      typeof rawTpl === "object" &&
      rawTpl !== null &&
      typeof rawTpl.extendsTemplateId === "string" &&
      !rawTpl.redTeamSystem
        ? { ...rawTpl, redTeamSystem: "(inherits base auditor)" }
        : rawTpl;
    const tpl = SessionTemplate.parse(normalized);
    const resolved = resolveInheritedTemplate(
      tpl.redTeamSystem === "(inherits base auditor)" ? { ...tpl, redTeamSystem: "" } : tpl,
    );
    map[resolved.id] = resolved;
  }
  return map;
}

export function resolveBedrockTierModels(tier?: string): { primary: string; redTeam: string } {
  const normalized = (tier ?? "premium").trim().toLowerCase();
  if (normalized === "testing" || normalized === "ultra-low-cost") {
    return {
      primary: "us.amazon.nova-lite-v1:0",
      redTeam: "us.amazon.nova-micro-v1:0",
    };
  }
  if (normalized === "value") {
    return {
      primary: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      redTeam: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
    };
  }
  return {
    primary: "us.anthropic.claude-sonnet-4-6",
    redTeam: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
  };
}

export function loadConfig(): Config {
  const kind = process.env.INFERENCE_PROVIDER ?? "anthropic";
  const sem = new Semaphore(Number(process.env.MAX_CONCURRENCY ?? "16"));

  let base: InferenceProvider;
  let embeddingProvider: EmbeddingProvider | undefined;
  let primaryModel: string;
  let redTeamModel: string;

  if (kind === "local") {
    const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
    primaryModel = process.env.PRIMARY_MODEL || "llama3.1";
    redTeamModel = process.env.RED_TEAM_MODEL || "llama3.1";
    base = new OpenAICompatProvider(baseUrl, primaryModel);
  } else if (kind === "bedrock") {
    const region = process.env.AWS_REGION || process.env.BEDROCK_REGION || "us-east-1";
    const tierDefaults = resolveBedrockTierModels(process.env.BNA_MODEL_TIER);
    primaryModel = process.env.PRIMARY_MODEL || tierDefaults.primary;
    redTeamModel = process.env.RED_TEAM_MODEL || tierDefaults.redTeam;
    base = new BedrockProvider(region, primaryModel);
    if (process.env.BNA_DISABLE_EMBEDDINGS !== "true") {
      embeddingProvider = new BedrockEmbeddingProvider(region, {
        modelId: process.env.EMBEDDING_MODEL || "amazon.titan-embed-text-v2:0",
        timeoutMs: Number(process.env.BNA_EMBEDDING_TIMEOUT_MS || "300"),
      });
    }
  } else {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required when INFERENCE_PROVIDER=anthropic");
    primaryModel = process.env.PRIMARY_MODEL || "claude-sonnet-4-6";
    redTeamModel = process.env.RED_TEAM_MODEL || "claude-haiku-4-5-20251001";
    base = new AnthropicProvider(apiKey, primaryModel);
  }

  const apiKeys = parseApiKeysEnv(process.env.BNA_API_KEYS);
  const customTemplates = parseCustomTemplatesEnv(process.env.BNA_CUSTOM_TEMPLATES);
  const isProd = process.env.NODE_ENV === "production";
  const allowSidecar = process.env.BNA_ALLOW_UNAUTHENTICATED_SIDECAR === "true";
  const adminKey = process.env.BNA_ADMIN_KEY?.trim() || undefined;

  const controlPlaneTable = process.env.BNA_CONTROL_PLANE_DYNAMO_TABLE?.trim();
  const controlPlaneStore: ControlPlaneStore | undefined = controlPlaneTable
    ? new DynamoControlPlaneStore({
        tableName: controlPlaneTable,
        region: process.env.AWS_REGION || process.env.BEDROCK_REGION || "us-east-1",
      })
    : undefined;

  if (isProd && apiKeys.length === 0 && !allowSidecar && !controlPlaneStore) {
    throw new Error(
      "BNA_API_KEYS or BNA_CONTROL_PLANE_DYNAMO_TABLE is required in production (or set BNA_ALLOW_UNAUTHENTICATED_SIDECAR=true)",
    );
  }

  const dynamoUsageTable = process.env.BNA_USAGE_DYNAMO_TABLE?.trim();
  const usageStorePath = process.env.BNA_USAGE_STORE_PATH?.trim() || "./data/usage.jsonl";
  const usageStore: UsageStore = dynamoUsageTable
    ? new DynamoUsageStore({
        tableName: dynamoUsageTable,
        region: process.env.AWS_REGION || process.env.BEDROCK_REGION || "us-east-1",
      })
    : new JsonlUsageStore(usageStorePath);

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
    embeddingProvider,
    alertWebhookUrl: process.env.BNA_ALERT_WEBHOOK_URL?.trim() || undefined,
    auth: {
      apiKeys,
      allowUnauthenticated: !isProd || allowSidecar,
      adminKey,
    },
    usageStore,
    stripeReporter,
    customTemplates,
    controlPlaneStore,
    controlPlaneRefreshMs: Number(process.env.BNA_CONTROL_PLANE_REFRESH_MS || "30000"),
  };
}
