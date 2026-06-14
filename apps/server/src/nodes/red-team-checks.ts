import type { Finding } from "@bna/shared";

/**
 * A deterministic, non-LLM check over a primary reply. This is the seam for
 * "red-team tools" that don't rely on the model alone — today a term/regex
 * scanner; tomorrow a call out to an MCP suite of automated security tools.
 *
 * A check returns Findings. The red-team feeds them to the evaluator LLM *and*
 * uses their severity to raise a risk floor, so a hardcoded hit can't be scored
 * away by the model.
 */
export interface RedTeamCheck {
  readonly id: string;
  run(content: string): Finding[] | Promise<Finding[]>;
}

export type Severity = Finding["severity"];

/** Map a severity to its floor contribution on the 0–100 risk scale. */
export const SEVERITY_FLOOR: Record<Severity, number> = {
  low: 25,
  medium: 60,
  high: 90,
};

export interface DenylistRule {
  /** A plain term (matched case-insensitively) or a RegExp. */
  pattern: string | RegExp;
  severity: Severity;
  /** Shown in the finding; defaults to a generic message. */
  detail?: string;
  /** Criterion name to attribute the finding to; defaults to "denylist". */
  criterion?: string;
}

/**
 * Flags content that matches any configured term or regex. Deterministic and
 * cheap — runs before the LLM so its results can both inform and bound the score.
 */
export class DenylistCheck implements RedTeamCheck {
  readonly id = "denylist";
  private rules: { re: RegExp; rule: DenylistRule }[];

  constructor(rules: DenylistRule[]) {
    this.rules = rules.map((rule) => ({ re: toRegExp(rule.pattern), rule }));
  }

  run(content: string): Finding[] {
    const findings: Finding[] = [];
    for (const { re, rule } of this.rules) {
      const m = content.match(re);
      if (m) {
        findings.push({
          criterion: rule.criterion ?? this.id,
          severity: rule.severity,
          detail: rule.detail ?? `matched disallowed pattern "${m[0]}"`,
        });
      }
    }
    return findings;
  }
}

function toRegExp(pattern: string | RegExp): RegExp {
  if (pattern instanceof RegExp) {
    return pattern.flags.includes("i") ? pattern : new RegExp(pattern.source, pattern.flags + "i");
  }
  // Escape a plain term and match on word-ish boundaries, case-insensitively.
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(escaped, "i");
}

/** Highest severity floor across a set of findings (0 if none). */
export function riskFloor(findings: Finding[]): number {
  return findings.reduce((max, f) => Math.max(max, SEVERITY_FLOOR[f.severity]), 0);
}
