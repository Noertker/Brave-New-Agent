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

/** Envelope carried on the internal bus between nodes. */
export const BusMessage = z.object({
  id: z.string(),
  sessionId: z.string(),
  content: z.string(),
  ts: z.number(),
  context: AuditContext.optional(),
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

export const ApiKeyEntrySchema = z.object({
  clientId: z.string().min(1).max(64),
  key: z.string().min(16),
  /** Exact template IDs, prefix globs ending in "*", or "*" for all templates. */
  allowedTemplates: z.array(z.string().min(1)).min(1),
  rateLimitPerMinute: z.number().int().positive().max(10_000).default(60),
});
export type ApiKeyEntry = z.infer<typeof ApiKeyEntrySchema>;
export const ApiKeyListSchema = z.array(ApiKeyEntrySchema);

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

export const AuditResponse = z.object({
  action: VerdictAction,
  finalReply: z.string(),
  delivered: z.boolean(),
  escalateToHuman: z.boolean(),
  reason: z.string(),
  auditEvent: AuditEvent,
});
export type AuditResponse = z.infer<typeof AuditResponse>;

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
