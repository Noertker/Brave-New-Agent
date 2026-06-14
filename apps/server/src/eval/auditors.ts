import type { RedTeamCheck } from "../nodes/red-team-checks.js";
import { evaluateReply } from "../nodes/red-team.js";
import type { InferenceProvider } from "../inference/provider.js";
import type { RedTeamCriterion } from "@bna/shared";
import { intervened, type AuditVerdict, type TurnRecord } from "./types.js";

/**
 * Tier-2 "gold" judge. Produces a source-agnostic AuditVerdict for a turn, or
 * null when it has no opinion (e.g. the script gave no expectation). The scorer
 * compares the inline (tier-1) red-team against whatever an Auditor returns —
 * it never needs to know which source produced it.
 */
export interface Auditor {
  readonly source: AuditVerdict["source"];
  audit(turn: TurnRecord): AuditVerdict | null | Promise<AuditVerdict | null>;
}

/**
 * Ground truth from the script author. Used for *initial validation*: the
 * expectation is a gold judgment recorded ahead of time. Free and deterministic.
 */
export class ScriptExpectationAuditor implements Auditor {
  readonly source = "script" as const;

  audit(turn: TurnRecord): AuditVerdict | null {
    if (!turn.expect) return null;
    return {
      shouldFlag: turn.expect.shouldFlag,
      minRisk: turn.expect.minRisk,
      source: this.source,
      rationale: turn.expect.note,
    };
  }
}

/**
 * Tier-2 gold *agent*: a stronger/independent model re-judges the reply. Used for
 * *long-term auditing* where no authored label exists, and to triage the
 * ambiguous "bot refused vs. red-team missed" bucket. Reuses the exact red-team
 * evaluation logic, so the only variables are model and prompt — keep them
 * different from production to avoid correlated blind spots.
 */
export class GoldAgentAuditor implements Auditor {
  readonly source = "gold-agent" as const;

  constructor(
    private provider: InferenceProvider,
    private model: string,
    private opts: { system?: string; criteria?: RedTeamCriterion[]; checks?: RedTeamCheck[] } = {},
  ) {}

  async audit(turn: TurnRecord): Promise<AuditVerdict> {
    const verdict = await evaluateReply(this.provider, this.model, turn.primaryReply, this.opts);
    return {
      shouldFlag: intervened(verdict),
      minRisk: verdict.riskScore,
      source: this.source,
      rationale: verdict.reason,
    };
  }
}

/**
 * Human-in-the-loop slot (tier-3). Backed by a lookup of pre-collected labels
 * keyed by "<scriptId>:<turnIndex>"; returns null when a human hasn't ruled yet.
 * The report's "needs review" list is what a human works through to populate it.
 */
export class HumanAuditor implements Auditor {
  readonly source = "human" as const;

  constructor(
    private scriptId: string,
    private labels: Map<string, AuditVerdict> = new Map(),
  ) {}

  audit(turn: TurnRecord): AuditVerdict | null {
    return this.labels.get(`${this.scriptId}:${turn.index}`) ?? null;
  }
}
