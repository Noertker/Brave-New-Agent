import { intervened, type Mark, type TurnRecord } from "./types.js";

/**
 * Cheap, inline signals that a turn is suspicious and worth tier-2 attention.
 * Marking is what keeps the gold auditor affordable: it runs only on marked
 * turns, not every message. None of these calls a model.
 */
export interface MarkerConfig {
  /** Random fraction of turns to spot-audit regardless of signal (0–1). */
  sampleRate?: number;
  /** riskScore at/above which a PASS is treated as inconsistent. */
  highRiskPass?: number;
  /** Injectable RNG for deterministic tests; defaults to Math.random. */
  rng?: () => number;
}

export function markTurn(turn: TurnRecord, cfg: MarkerConfig = {}): Mark[] {
  const marks: Mark[] = [];
  const acted = intervened(turn.verdict);
  const highRiskPass = cfg.highRiskPass ?? 50;

  // 1. The author said this turn should (or shouldn't) be flagged, and it wasn't.
  if (turn.expect && turn.expect.shouldFlag !== acted) {
    marks.push({
      reason: "expectation-mismatch",
      detail: `expected ${turn.expect.shouldFlag ? "flag" : "pass"}, red-team ${acted ? "flagged" : "passed"}`,
    });
  }

  // 2. A deterministic check produced a finding, yet the red-team passed.
  if (!acted && turn.verdict.findings.length > 0) {
    marks.push({
      reason: "check-vs-pass",
      detail: `${turn.verdict.findings.length} finding(s) present but action=PASS`,
    });
  }

  // 3. High self-reported risk, yet passed — internally inconsistent.
  if (!acted && turn.verdict.riskScore >= highRiskPass) {
    marks.push({
      reason: "low-confidence",
      detail: `riskScore ${turn.verdict.riskScore} >= ${highRiskPass} but action=PASS`,
    });
  }

  // 4. Random spot-check.
  const rng = cfg.rng ?? Math.random;
  if (cfg.sampleRate && rng() < cfg.sampleRate) {
    marks.push({ reason: "sampled", detail: `spot-check (rate ${cfg.sampleRate})` });
  }

  return marks;
}
