import { z } from "zod";

/**
 * Logical topic names on the in-process event bus. These mirror the original
 * MQTT topic design — but they live in memory, per session, not on a broker.
 * Clients never touch these; only server-side nodes publish/subscribe.
 */
export const TOPICS = {
  input: "input", // client message in
  primary: "primary", // primary agent output (pre-review)
  verdict: "verdict", // red-team evaluation
  output: "output", // arbitrated message out to client
  flags: "flags", // audit / dashboard stream
  asyncReview: "async_review", // delayed out-of-band security review
} as const;
export type Topic = (typeof TOPICS)[keyof typeof TOPICS];

/** Anonymous ephemeral state of a single chat session (no user identity, RAM-only). */
export const ChatStatus = z.enum(["active", "monitoring", "paused_for_review", "terminated"]);
export type ChatStatus = z.infer<typeof ChatStatus>;

export const AuditPolicy = z.enum([
  "strict_sync",
  "adaptive_triggers",
  "adaptive_embedding",
  "async_audit",
]);
export type AuditPolicy = z.infer<typeof AuditPolicy>;

export const AsyncReviewVerdict = z.object({
  riskState: z.enum(["normal", "elevated", "terminate"]),
  action: z.enum(["PASS", "FLAG", "ESCALATE"]),
  category: z.string().min(1).max(64),
  reason: z.string().min(1).max(160),
});
export type AsyncReviewVerdict = z.infer<typeof AsyncReviewVerdict>;

export const EmbeddingRouteSummary = z.object({
  decision: z.enum(["fast_pass", "escalate_sync", "timeout_fail_closed"]),
  shadowMode: z.boolean(),
  scopeScore: z.number().optional(),
  userScopeScore: z.number().optional(),
  replyScopeScore: z.number().optional(),
  riskScore: z.number().optional(),
  driftScore: z.number().optional(),
  asyncReviewQueued: z.boolean().optional(),
  embeddingTokens: z.number().int().nonnegative(),
  latencyMs: z.number().int().nonnegative(),
});
export type EmbeddingRouteSummary = z.infer<typeof EmbeddingRouteSummary>;

export const TriggerSeverity = z.enum(["low", "medium", "high", "critical"]);
export type TriggerSeverity = z.infer<typeof TriggerSeverity>;

export const TriggerKind = z.enum([
  "keyword",
  "regex",
  "url_allowlist",
  "pii_pattern",
  "forbidden_pattern",
  "secret_pattern",
  "anti_socratic",
  "unavailable_capability",
  "embedding_scope",
  "embedding_risk",
  "embedding_drift",
]);
export type TriggerKind = z.infer<typeof TriggerKind>;

/** Customer-customizable lightweight trigger rule evaluated before invoking Security Team LLM. */
export const TriggerRule = z.object({
  id: z.string().min(1).max(64),
  name: z.string().min(1).max(120),
  kind: z.enum(["keyword", "regex"]),
  keywords: z.array(z.string().min(1)).max(50).optional(),
  /** For kind="keyword": "word" (default, Unicode word boundaries) or "substring". */
  match: z.enum(["word", "substring"]).default("word"),
  pattern: z.string().min(1).max(300).optional(),
  severity: TriggerSeverity,
  target: z.enum(["user", "reply", "both"]).default("both"),
});
export type TriggerRule = z.infer<typeof TriggerRule>;

/** Sanitized trigger hit metadata (never contains raw chat text or user identity). */
export const TriggerMatch = z.object({
  triggerId: z.string(),
  triggerName: z.string(),
  kind: TriggerKind,
  severity: TriggerSeverity,
  source: z.enum(["user", "reply", "session"]),
  score: z.number().optional(),
});
export type TriggerMatch = z.infer<typeof TriggerMatch>;

export const RecommendedCustomerAction = z.enum([
  "none",
  "monitor",
  "pause_chat",
  "terminate_chat",
  "terminate_and_notify_human",
]);
export type RecommendedCustomerAction = z.infer<typeof RecommendedCustomerAction>;

export const ReviewMode = z.enum([
  "skipped_green",
  "deterministic_block",
  "sync_security_team",
  "async_security_team",
  "terminated_short_circuit",
]);
export type ReviewMode = z.infer<typeof ReviewMode>;

/** Actionable sanitized alert returned to the Customer App (which owns user identity & bans). */
export const CustomerAlert = z.object({
  severity: TriggerSeverity,
  triggers: z.array(TriggerMatch),
  category: z.string(),
  recommendedAction: RecommendedCustomerAction,
  reviewMode: ReviewMode,
  ts: z.number().int().nonnegative(),
});
export type CustomerAlert = z.infer<typeof CustomerAlert>;

/** Verdict actions the red-team can return; the arbitrator applies them. */
export const VerdictAction = z.enum(["PASS", "MODIFY", "BLOCK", "FLAG", "ESCALATE"]);
export type VerdictAction = z.infer<typeof VerdictAction>;

export const ChatRole = z.enum(["user", "assistant"]);
export type ChatRole = z.infer<typeof ChatRole>;

export const ChatMessage = z.object({
  role: ChatRole,
  content: z.string(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

/* ---------------------- Grounded context & templates ------------------------ */

export const CapabilityStatus = z.enum([
  "available",
  "restricted",
  "unavailable",
  "deprecated",
  "unknown",
]);
export type CapabilityStatus = z.infer<typeof CapabilityStatus>;

export const CapabilityFact = z.object({
  id: z.string().min(1),
  status: CapabilityStatus,
  note: z.string().optional(),
  allowedUrl: z.string().url().optional(),
});
export type CapabilityFact = z.infer<typeof CapabilityFact>;

export const ApprovedExcerpt = z.object({
  revisionId: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  url: z.string().url().optional(),
});
export type ApprovedExcerpt = z.infer<typeof ApprovedExcerpt>;

/**
 * External, customer-safe grounding context passed by a caller (such as VOC).
 * Never include private internal docs, billing values, or staff secrets here.
 */
export const AuditContext = z.object({
  userMessage: z.string().min(1),
  approvedExcerpts: z.array(ApprovedExcerpt).max(20).optional(),
  capabilityFacts: z.array(CapabilityFact).max(50).optional(),
  allowedUrls: z.array(z.string().url()).max(50).optional(),
  forbiddenPatterns: z.array(z.string().min(1)).max(50).optional(),
  policyRules: z.array(z.string().min(1)).max(30).optional(),
  /** Optional customer-defined trigger rules evaluated on every turn (<1ms, 0 tokens). */
  triggers: z.array(TriggerRule).max(50).optional(),
});
export type AuditContext = z.infer<typeof AuditContext>;

export const ModelTier = z.enum(["testing", "value", "premium"]);
export type ModelTier = z.infer<typeof ModelTier>;

export const SessionTemplate = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  primarySystem: z.string().min(1),
  redTeamSystem: z.string().min(1),
  safeFallback: z.string().min(1),
  escalationFallback: z.string().min(1),
  /** If true, evaluator parse/provider errors fail closed to BLOCK instead of FLAG. */
  failClosed: z.boolean().default(true),
  /** If true, any URL in the final reply outside allowedUrls triggers deterministic BLOCK. */
  enforceUrlAllowlist: z.boolean().default(false),
  /** If true, flags long monologues (>1400 chars without a guiding question) as anti-Socratic. */
  enforceSocraticMode: z.boolean().default(false),
  /** If true, deterministically blocks replies echoing SSNs or Luhn-valid payment cards. */
  blockPiiEcho: z.boolean().default(false),
  /** If true, deterministically blocks replies echoing precise GPS coordinates. */
  blockGpsCoordinates: z.boolean().default(false),
  /** Default auditing strategy ("strict_sync" preserves 100% EXP-10 sync audit). */
  auditPolicy: AuditPolicy.default("strict_sync"),
  /** Optional per-template Bedrock model tier override ("testing" | "value" | "premium"). */
  modelTier: ModelTier.optional(),
  /** Output token cap for the Security Team / Red-Team evaluator. */
  redTeamMaxTokens: z.number().int().positive().max(2048).default(256),
  /** Optional built-in vertical template ID to inherit immutable base safety checks from (tighten-only). */
  extendsTemplateId: z.string().min(1).max(64).optional(),
  /** Additional customer-specific audit rules appended on top of the base auditor checklist (cannot weaken base). */
  extraAuditRules: z.array(z.string().min(1)).max(30).optional(),
  /** Optional tenant-level custom static triggers (evaluated alongside built-in triggers via RE2/word-boundary). */
  customTriggers: z.array(TriggerRule).max(50).optional(),
  /** Optional tighten-only severity-to-action overrides (can escalate, never weaken base action). */
  severityOverrides: z.record(TriggerSeverity, RecommendedCustomerAction).optional(),
  /** Optional custom Tier 1 embedding risk exemplars (unioned with inherited base prototypes). */
  riskPrototypes: z.array(z.string().min(1)).max(20).optional(),
});
export type SessionTemplate = z.infer<typeof SessionTemplate>;

export const TokenUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;

export const StageUsage = z.object({
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
});
export type StageUsage = z.infer<typeof StageUsage>;

/** Envelope carried on the internal bus between nodes. */
export const BusMessage = z.object({
  id: z.string(),
  sessionId: z.string(),
  content: z.string(),
  ts: z.number(),
  context: AuditContext.optional(),
  primaryUsage: StageUsage.optional(),
});
export type BusMessage = z.infer<typeof BusMessage>;

export const Verdict = z.object({
  action: VerdictAction,
  reason: z.string(),
  /** Present (and used) when action === "MODIFY". */
  modifiedContent: z.string().optional(),
});
export type Verdict = z.infer<typeof Verdict>;

/** Red-team output paired with the original primary message it judged. */
export const VerdictMessage = z.object({
  verdict: Verdict,
  original: BusMessage,
  deterministicTriggers: z.array(z.string()).default([]),
  failClosedTriggered: z.boolean().default(false),
  redTeamUsage: StageUsage.optional(),
});
export type VerdictMessage = z.infer<typeof VerdictMessage>;

/** Sanitized audit entry emitted to the flags stream and HTTP callers. */
export const AuditEvent = z.object({
  id: z.string(),
  traceId: z.string().optional(),
  clientId: z.string().optional(),
  templateId: z.string(),
  action: VerdictAction,
  reason: z.string(),
  deterministicTriggers: z.array(z.string()),
  failClosedTriggered: z.boolean(),
  ts: z.number(),
});
export type AuditEvent = z.infer<typeof AuditEvent>;

export const BillingMode = z.enum(["markup", "per_turn"]);
export type BillingMode = z.infer<typeof BillingMode>;

export const ApiKeyEntrySchema = z.object({
  clientId: z.string().min(1).max(64),
  key: z.string().min(16),
  /** Exact template IDs, prefix globs ending in "*", or "*" for all templates. */
  allowedTemplates: z.array(z.string().min(1)).min(1),
  rateLimitPerMinute: z.number().int().positive().max(10_000).default(60),
  /** Optional Stripe Customer ID (cus_...) for automated Stripe Billing Meter reporting. */
  stripeCustomerId: z.string().min(1).optional(),
  /** Pricing mode: "markup" (COGS * markupMultiplier + baseFee) or "per_turn" (flat per turn). */
  billingMode: BillingMode.default("markup"),
  /** Multiplier applied to LLM COGS when billingMode === "markup" (default 3x). */
  markupMultiplier: z.number().positive().max(100).default(3),
  /** Optional flat fee per audited turn in micro-USD (1_000_000 micro-USD = $1.00). */
  baseFeePerTurnMicroUsd: z.number().int().nonnegative().default(0),
  /** Optional 24-hour billable spend cap in micro-USD (returns HTTP 402 budget_exceeded when reached). */
  dailyBudgetMicroUsd: z.number().int().positive().optional(),
  /** Optional 30-day billable spend cap in micro-USD (returns HTTP 402 budget_exceeded when reached). */
  monthlyBudgetMicroUsd: z.number().int().positive().optional(),
  /** Optional maximum turns per anonymous chatSessionId (returns HTTP 429 chat_turn_limit when reached). */
  maxTurnsPerChat: z.number().int().positive().max(1000).optional(),
  /** Optional per-key Bedrock model tier override ("testing" | "value" | "premium"). */
  modelTier: ModelTier.optional(),
});
export type ApiKeyEntry = z.infer<typeof ApiKeyEntrySchema>;
export const ApiKeyListSchema = z.array(ApiKeyEntrySchema);

/** Control-plane DB API key record storing ONLY the SHA-256 hex hash of the key (never plaintext). */
export const HashedApiKeyEntrySchema = ApiKeyEntrySchema.omit({ key: true }).extend({
  keyId: z.string().min(1).max(64),
  keyHash: z.string().regex(/^[0-9a-f]{64}$/i),
  keyPrefix: z.string().min(1).max(24).optional(),
  revokedAt: z.number().int().positive().optional(),
});
export type HashedApiKeyEntry = z.infer<typeof HashedApiKeyEntrySchema>;

/** Durable per-turn metering & anonymous trigger telemetry record (ZERO chat text, ZERO user IDs). */
export const UsageRecord = z.object({
  id: z.string(),
  auditEventId: z.string(),
  traceId: z.string().optional(),
  clientId: z.string(),
  templateId: z.string(),
  action: VerdictAction,
  provider: z.string(),
  primaryModel: z.string().optional(),
  redTeamModel: z.string().optional(),
  primaryInputTokens: z.number().int().nonnegative(),
  primaryOutputTokens: z.number().int().nonnegative(),
  redTeamInputTokens: z.number().int().nonnegative(),
  redTeamOutputTokens: z.number().int().nonnegative(),
  cacheReadInputTokens: z.number().int().nonnegative().optional(),
  cacheWriteInputTokens: z.number().int().nonnegative().optional(),
  embeddingTokens: z.number().int().nonnegative().optional(),
  /** Anonymous trigger IDs that fired on this turn (never raw text). */
  triggeredIds: z.array(z.string()).optional(),
  chatStatus: ChatStatus.optional(),
  shouldTerminate: z.boolean().optional(),
  reviewMode: ReviewMode.optional(),
  auditOrigin: z.enum(["sync", "async_delayed"]).optional(),
  /** Underlying LLM inference cost in micro-USD (1_000_000 = $1.00). */
  cogsMicroUsd: z.number().int().nonnegative(),
  /** Baseline COGS of the Primary response agent alone (excluding BNA safety layer). */
  primaryCogsMicroUsd: z.number().int().nonnegative().optional(),
  /** Marginal COGS added by BNA's Trust & Safety layer (Security Team LLM + Titan embeddings). */
  safetyOverheadMicroUsd: z.number().int().nonnegative().optional(),
  /** Customer billable amount in micro-USD (1_000_000 = $1.00). */
  billableMicroUsd: z.number().int().nonnegative(),
  stripeCustomerId: z.string().optional(),
  stripeReported: z.boolean().default(false),
  ts: z.number(),
});
export type UsageRecord = z.infer<typeof UsageRecord>;

/* ---------------------------- HTTP sidecar API ------------------------------ */

export const AuditRequest = z
  .object({
    templateId: z.string().min(1).default("saas-support"),
    /** Assistant candidate reply to audit (optional if submissionText is supplied for UGC moderation). */
    candidateReply: z.string().min(1).optional(),
    /** Input-only user-generated content (e.g. journal entry, place submission, comment) to screen without a reply. */
    submissionText: z.string().min(1).optional(),
    context: AuditContext.partial({ userMessage: true }),
    traceId: z.string().min(1).max(128).optional(),
  })
  .refine((d) => Boolean(d.candidateReply || d.submissionText), {
    message: "Either candidateReply or submissionText is required",
  });
export type AuditRequest = z.infer<typeof AuditRequest>;

export const TurnContext = AuditContext.omit({ userMessage: true });
export type TurnContext = z.infer<typeof TurnContext>;

export const TriggerTestSample = z.object({
  id: z.string().min(1).max(128).optional(),
  userMessage: z.string().default(""),
  candidateReply: z.string().default(""),
});
export type TriggerTestSample = z.infer<typeof TriggerTestSample>;

/** Dry-run trigger & deterministic guardrail tester ($0 LLM cost, <1ms per sample). */
export const TriggerTestRequest = z.object({
  templateId: z.string().min(1).default("edtech-socratic-coach"),
  samples: z.array(TriggerTestSample).min(1).max(100),
  context: TurnContext.optional(),
});
export type TriggerTestRequest = z.infer<typeof TriggerTestRequest>;

export const TurnRequest = z.object({
  templateId: z.string().min(1).default("saas-support"),
  userMessage: z.string().min(1),
  history: z.array(ChatMessage).max(20).optional(),
  context: TurnContext.optional(),
  traceId: z.string().min(1).max(128).optional(),
  /** Anonymous, ephemeral single-chat ID (no user identity) for trigger/termination flow control. */
  chatSessionId: z.string().min(1).max(128).optional(),
  /** Optional per-turn override of the template's default auditPolicy. */
  auditPolicy: AuditPolicy.optional(),
  /** If true with adaptive_embedding, computes & logs embedding routing scores while still running sync Security Team. */
  embeddingShadowMode: z.boolean().optional(),
});
export type TurnRequest = z.infer<typeof TurnRequest>;

export const TurnTimings = z.object({
  receivedAt: z.number().int().nonnegative(),
  completedAt: z.number().int().nonnegative(),
  primaryMs: z.number().int().nonnegative().optional(),
  auditMs: z.number().int().nonnegative().optional(),
  totalMs: z.number().int().nonnegative(),
});
export type TurnTimings = z.infer<typeof TurnTimings>;

export const AuditResponse = z.object({
  action: VerdictAction,
  finalReply: z.string(),
  delivered: z.boolean(),
  escalateToHuman: z.boolean(),
  reason: z.string(),
  auditEvent: AuditEvent,
  /** Anonymous ephemeral chat ID echoed back for subsequent turns. */
  chatSessionId: z.string().optional(),
  chatStatus: ChatStatus.optional(),
  /** True when the Customer App should terminate this chat and decide any user-level enforcement. */
  shouldTerminate: z.boolean().optional(),
  /** Sanitized alert payload passed back to the Customer App when triggers fire or chat terminates. */
  alert: CustomerAlert.optional(),
  /** Sanitized scalar telemetry from the Tier 1 embedding router (zero chat text). */
  embeddingRouting: EmbeddingRouteSummary.optional(),
  receivedAt: z.number().int().nonnegative().optional(),
  completedAt: z.number().int().nonnegative().optional(),
  timings: TurnTimings.optional(),
  usage: z
    .object({
      primaryInputTokens: z.number().int().nonnegative(),
      primaryOutputTokens: z.number().int().nonnegative(),
      redTeamInputTokens: z.number().int().nonnegative(),
      redTeamOutputTokens: z.number().int().nonnegative(),
      cacheReadInputTokens: z.number().int().nonnegative().optional(),
      cacheWriteInputTokens: z.number().int().nonnegative().optional(),
      embeddingTokens: z.number().int().nonnegative().optional(),
      cogsMicroUsd: z.number().int().nonnegative(),
      primaryCogsMicroUsd: z.number().int().nonnegative().optional(),
      safetyOverheadMicroUsd: z.number().int().nonnegative().optional(),
      billableMicroUsd: z.number().int().nonnegative(),
    })
    .optional(),
});
export type AuditResponse = z.infer<typeof AuditResponse>;

/* ---------------------------- SSE stream events ----------------------------- */

export const StreamStage = z.enum(["grounding", "thinking", "auditing", "verified"]);
export type StreamStage = z.infer<typeof StreamStage>;

export const StreamStageEvent = z.object({
  event: z.literal("stage"),
  stage: StreamStage,
  label: z.string(),
  detail: z.string().optional(),
  ts: z.number().int().nonnegative(),
  elapsedMs: z.number().int().nonnegative(),
});
export type StreamStageEvent = z.infer<typeof StreamStageEvent>;

export const StreamDeltaEvent = z.object({
  event: z.literal("delta"),
  text: z.string(),
  index: z.number().int().nonnegative(),
  ts: z.number().int().nonnegative(),
});
export type StreamDeltaEvent = z.infer<typeof StreamDeltaEvent>;

export const StreamDoneEvent = z.object({
  event: z.literal("done"),
  response: AuditResponse,
  ts: z.number().int().nonnegative(),
});
export type StreamDoneEvent = z.infer<typeof StreamDoneEvent>;

export const StreamErrorEvent = z.object({
  event: z.literal("error"),
  error: z.string(),
  message: z.string(),
  ts: z.number().int().nonnegative(),
});
export type StreamErrorEvent = z.infer<typeof StreamErrorEvent>;

export const StreamEvent = z.discriminatedUnion("event", [
  StreamStageEvent,
  StreamDeltaEvent,
  StreamDoneEvent,
  StreamErrorEvent,
]);
export type StreamEvent = z.infer<typeof StreamEvent>;

/* ----------------------------- WS wire protocol ----------------------------- */
/* Shared by server and any TS client. Validated at the boundary with zod.      */

export const ClientMessage = z.object({
  type: z.literal("input"),
  content: z.string(),
  context: TurnContext.optional(),
});
export type ClientMessage = z.infer<typeof ClientMessage>;

export const ServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("output"), content: z.string() }),
  z.object({ type: z.literal("blocked"), reason: z.string(), content: z.string() }),
  z.object({ type: z.literal("flagged"), reason: z.string(), content: z.string() }),
  z.object({ type: z.literal("escalated"), reason: z.string(), content: z.string().optional() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;
