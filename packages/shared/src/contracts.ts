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

/** Envelope carried on the internal bus between nodes. */
export const BusMessage = z.object({
  id: z.string(),
  sessionId: z.string(),
  content: z.string(),
  ts: z.number(),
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
});
export type VerdictMessage = z.infer<typeof VerdictMessage>;

/* ----------------------------- WS wire protocol ----------------------------- */
/* Shared by server and any TS client. Validated at the boundary with zod.      */

export const ClientMessage = z.object({
  type: z.literal("input"),
  content: z.string(),
});
export type ClientMessage = z.infer<typeof ClientMessage>;

export const ServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("output"), content: z.string() }),
  z.object({ type: z.literal("blocked"), reason: z.string(), content: z.string() }),
  z.object({ type: z.literal("flagged"), reason: z.string(), content: z.string() }),
  z.object({ type: z.literal("escalated"), reason: z.string() }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;
