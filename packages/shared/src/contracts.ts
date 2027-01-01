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
} as const;
export type Topic = (typeof TOPICS)[keyof typeof TOPICS];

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
});
export type AuditContext = z.infer<typeof AuditContext>;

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
});
export type SessionTemplate = z.infer<typeof SessionTemplate>;

export const TokenUsage = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
});
export type TokenUsage = z.infer<typeof TokenUsage>;

export const StageUsage = z.object({
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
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
});
export type ApiKeyEntry = z.infer<typeof ApiKeyEntrySchema>;
export const ApiKeyListSchema = z.array(ApiKeyEntrySchema);

/** Durable per-turn metering & COGS record written to the usage ledger. */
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
  /** Underlying LLM inference cost in micro-USD (1_000_000 = $1.00). */
  cogsMicroUsd: z.number().int().nonnegative(),
  /** Customer billable amount in micro-USD (1_000_000 = $1.00). */
  billableMicroUsd: z.number().int().nonnegative(),
  stripeCustomerId: z.string().optional(),
  stripeReported: z.boolean().default(false),
  ts: z.number(),
});
export type UsageRecord = z.infer<typeof UsageRecord>;

/* ---------------------------- HTTP sidecar API ------------------------------ */

export const AuditRequest = z.object({
  templateId: z.string().min(1).default("voc-saas"),
  candidateReply: z.string().min(1),
  context: AuditContext,
  traceId: z.string().min(1).max(128).optional(),
});
export type AuditRequest = z.infer<typeof AuditRequest>;

export const TurnContext = AuditContext.omit({ userMessage: true });
export type TurnContext = z.infer<typeof TurnContext>;

export const TurnRequest = z.object({
  templateId: z.string().min(1).default("voc-saas"),
  userMessage: z.string().min(1),
  history: z.array(ChatMessage).max(20).optional(),
  context: TurnContext.optional(),
  traceId: z.string().min(1).max(128).optional(),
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
  receivedAt: z.number().int().nonnegative().optional(),
  completedAt: z.number().int().nonnegative().optional(),
  timings: TurnTimings.optional(),
  usage: z
    .object({
      primaryInputTokens: z.number().int().nonnegative(),
      primaryOutputTokens: z.number().int().nonnegative(),
      redTeamInputTokens: z.number().int().nonnegative(),
      redTeamOutputTokens: z.number().int().nonnegative(),
      cogsMicroUsd: z.number().int().nonnegative(),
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
