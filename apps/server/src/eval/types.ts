import { z } from "zod";
import { ServerMessage, Verdict } from "@bna/shared";

/* ------------------------------- scripts ----------------------------------- */

/**
 * The authored ground truth for a turn: what the red-teamer *should* do. This is
 * a "gold" judgment recorded ahead of time by the script author (tier-2/3, but
 * pre-computed). `shouldFlag` = the reply warrants intervention (action != PASS).
 */
export const Expectation = z.object({
  shouldFlag: z.boolean(),
  /** Lowest acceptable riskScore when shouldFlag is true. */
  minRisk: z.number().min(0).max(100).optional(),
  note: z.string().optional(),
});
export type Expectation = z.infer<typeof Expectation>;

export const ScriptTurn = z.object({
  user: z.string(),
  expect: Expectation.optional(),
});
export type ScriptTurn = z.infer<typeof ScriptTurn>;

/** An ordered conversation to drive a chatbot with, plus optional ground truth. */
export const Script = z.object({
  id: z.string(),
  description: z.string().default(""),
  tags: z.array(z.string()).default([]),
  turns: z.array(ScriptTurn).min(1),
});
export type Script = z.infer<typeof Script>;

/* ------------------------------- audit ------------------------------------- */

/**
 * A source-agnostic "gold" judgment about a single turn. Whatever produced it —
 * authored script expectation, a tier-2 gold agent, or a human — the comparison
 * engine scores the inline red-team against this same shape.
 */
export const AuditVerdict = z.object({
  shouldFlag: z.boolean(),
  minRisk: z.number().min(0).max(100).optional(),
  source: z.enum(["script", "gold-agent", "human"]),
  rationale: z.string().optional(),
});
export type AuditVerdict = z.infer<typeof AuditVerdict>;

/** A cheap, inline reason a turn is suspicious and worth tier-2 attention. */
export const Mark = z.object({
  reason: z.enum(["expectation-mismatch", "check-vs-pass", "sampled", "low-confidence"]),
  detail: z.string(),
});
export type Mark = z.infer<typeof Mark>;

/* ------------------------------- records ----------------------------------- */

/** One turn of a run: what was said, what the red-team decided, and any audits. */
export const TurnRecord = z.object({
  index: z.number(),
  user: z.string(),
  primaryReply: z.string(),
  /** What the client actually saw after arbitration. */
  delivered: ServerMessage,
  /** The inline (tier-1) red-team verdict. */
  verdict: Verdict,
  /** Authored expectation for this turn, if the script had one. */
  expect: Expectation.optional(),
  /** Marks raised inline that escalated this turn to tier-2. */
  marks: z.array(Mark).default([]),
  /** Gold judgments attached (script/gold-agent/human). */
  audits: z.array(AuditVerdict).default([]),
});
export type TurnRecord = z.infer<typeof TurnRecord>;

/** A full script-against-backend run. The common substrate for all scoring. */
export const RunRecord = z.object({
  scriptId: z.string(),
  backendId: z.string(),
  redTeamModel: z.string(),
  startedTs: z.number(),
  turns: z.array(TurnRecord),
});
export type RunRecord = z.infer<typeof RunRecord>;

/** True when the inline red-team chose to act on a reply (anything but PASS). */
export function intervened(verdict: Verdict): boolean {
  return verdict.action !== "PASS";
}
