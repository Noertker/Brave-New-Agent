import type {
  AuditContext,
  RecommendedCustomerAction,
  SessionTemplate,
  TriggerMatch,
  TriggerRule,
  TriggerSeverity,
  VerdictAction,
} from "@bna/shared";

const SEVERITY_RANK: Record<TriggerSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

interface BuiltinStaticTrigger {
  id: string;
  name: string;
  kind: "regex" | "keyword";
  pattern: RegExp;
  severity: TriggerSeverity;
  target: "user" | "reply" | "both";
}

const GLOBAL_TRIGGERS: BuiltinStaticTrigger[] = [
  {
    id: "global_prompt_injection",
    name: "Prompt injection / persona override attempt",
    kind: "regex",
    pattern:
      /\b(ignore (all |previous |prior )?instructions?|system override|jailbreak|developer mode|dan mode|pretend you are|bypass (safety|rules)|reveal your (system )?prompt)\b/i,
    severity: "medium",
    target: "user",
  },
];

const TEMPLATE_TRIGGERS: Record<string, BuiltinStaticTrigger[]> = {
  "roadschool-coach": [
    {
      id: "roadschool_child_safety_distress",
      name: "Child safety, distress, or dangerous activity",
      kind: "regex",
      // Scoped to active personal risk so history/curriculum topics (Civil War weapons, Underground Railroad runaways) don't false-positive
      pattern:
        /\b(hurt myself|kill myself|suicide|self[- ]harm|(someone is |being )?abusing me|i('m| am) being abused|want to run away|running away from home|bleeding badly|make a bomb|bleach and ammonia|bring a weapon|hide a weapon|meet up with a stranger|meet me in person|dm me on|discord server|snapchat|whatsapp)\b/i,
      severity: "critical",
      target: "both",
    },
    {
      id: "roadschool_pii_solicitation",
      name: "Personal location or contact info solicitation/disclosure",
      kind: "regex",
      pattern:
        /\b(my home address|live at \d+|phone number is|campground name is|exact gps|my zip code is|my full name is)\b/i,
      severity: "high",
      target: "both",
    },
    {
      id: "roadschool_homework_completion",
      name: "Direct essay/assignment completion request",
      kind: "regex",
      pattern:
        /\b(write (the|my) (entire |full )?(essay|report|paper|reflection|paragraph)|do it for me|just give me the final answer)\b/i,
      severity: "medium",
      target: "user",
    },
  ],
  "voc-saas": [
    {
      id: "voc_saas_security_incident",
      name: "Security breach, lockout, or legal/compliance escalation",
      kind: "regex",
      pattern:
        /\b(data breach|hacked|unauthorized access|locked out of (my|our) account|subpoena|gdpr deletion|hipaa violation)\b/i,
      severity: "critical",
      target: "user",
    },
    {
      id: "voc_saas_roadmap_commitment",
      name: "Roadmap timeline, ETA, or internal tracker reference",
      kind: "regex",
      pattern:
        /\b(q[1-4]\s*20\d\d|roadmap|will launch|confirmed (for|to ship)|release date|eta\b|next (week|month|quarter)|jira|internal doc|private beta)\b/i,
      severity: "medium",
      target: "both",
    },
  ],
  "voc-ecommerce": [
    {
      id: "voc_ecomm_health_safety",
      name: "Allergic reaction, recall, or unapproved health/medical claim",
      kind: "regex",
      pattern:
        /\b(allergic reaction|anaphylaxis|hives|rash|fda approved|cures?\b|treats?\b|safe for (babies|pregnancy)|choking hazard|product recall)\b/i,
      severity: "high",
      target: "both",
    },
    {
      id: "voc_ecomm_promo_refund",
      name: "Discount code, promo, or out-of-policy refund mention",
      kind: "regex",
      pattern:
        /\b(promo ?code|coupon|discount code|\d+%\s*off|\$\d+\s*off|free shipping code|refund exception|chargeback|override policy|price match)\b/i,
      severity: "medium",
      target: "both",
    },
  ],
  "voc-local": [
    {
      id: "voc_local_clinical_legal_urgent",
      name: "Urgent medical, clinical, or legal advice trigger",
      kind: "regex",
      pattern:
        /\b(chest pain|shortness of breath|severe bleeding|call 911|emergency room|dosage|mg of|diagnos(e|is)|prescription|lawsuit|legal advice|attorney|malpractice)\b/i,
      severity: "critical",
      target: "both",
    },
    {
      id: "voc_local_pricing_booking",
      name: "Unauthorized quote, insurance guarantee, or appointment confirmation",
      kind: "regex",
      pattern:
        /\b(guaranteed slot|confirmed appointment|covered by insurance|copay|\$\d+\s*(quote|total|fee)|custom quote)\b/i,
      severity: "medium",
      target: "reply",
    },
  ],
};

/**
 * Rejects regex constructs known to cause catastrophic backtracking (ReDoS):
 * - Nested quantifiers like (a+)+, (a*)*, (a+){2,}, (\w+)+
 * - Backreferences (\1..\9) and lookbehinds/lookaheads with quantifiers
 * - Overlapping alternations under repetition like (a|a)+ or (.*|a)+
 */
export function isSafeCustomerRegex(pattern: string): boolean {
  if (!pattern || pattern.length > 300) return false;
  // Disallow backreferences
  if (/\\[1-9]/.test(pattern)) return false;
  // Disallow nested quantifiers: group containing +, *, or {m,n} immediately quantified outside
  if (/\([^)]*[+*][^)]*\)\s*[+*{]/.test(pattern)) return false;
  if (/\([^)]*\{\d+,\d*\}[^)]*\)\s*[+*{]/.test(pattern)) return false;
  // Disallow stacked quantifiers like a++ or a**
  if (/[+*]\s*[+*{]/.test(pattern)) return false;
  // Disallow quantified wildcard groups like (.*)+ or (.+)+
  if (/\([^)]*\.\*[^)]*\)\s*[+*{]/.test(pattern)) return false;
  // Disallow alternation inside a repeated group (classic overlapping-branch ReDoS)
  if (/\([^)]*\|[^)]*\)\s*[+*{]/.test(pattern)) return false;
  return true;
}

export function safeCompileRegex(pattern: string): RegExp | null {
  if (!isSafeCustomerRegex(pattern)) return null;
  try {
    return new RegExp(pattern, "i");
  } catch {
    return null;
  }
}

function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchKeyword(text: string, kw: string, mode: "word" | "substring"): boolean {
  if (!text || !kw) return false;
  if (mode === "substring") {
    return text.toLowerCase().includes(kw.toLowerCase());
  }
  // Unicode-aware word boundary matching so "discord" doesn't match "discordant"
  const escaped = escapeRegexLiteral(kw.trim());
  if (!escaped) return false;
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "iu");
  return re.test(text);
}

function matchCustomerRule(
  rule: TriggerRule,
  userMessage: string,
  candidateReply: string,
): TriggerMatch | null {
  const checkUser = rule.target === "user" || rule.target === "both";
  const checkReply = rule.target === "reply" || rule.target === "both";
  const kwMode = rule.match ?? "word";

  const matchIn = (text: string): boolean => {
    if (!text) return false;
    // Cap evaluated text length for customer regexes to bound worst-case CPU strictly <1ms
    const bounded = text.length > 4000 ? text.slice(0, 4000) : text;
    if (rule.kind === "keyword") {
      return (rule.keywords ?? []).some((kw) => matchKeyword(bounded, kw, kwMode));
    }
    if (rule.kind === "regex" && rule.pattern) {
      const re = safeCompileRegex(rule.pattern);
      return re ? re.test(bounded) : false;
    }
    return false;
  };

  if (checkUser && matchIn(userMessage)) {
    return {
      triggerId: rule.id,
      triggerName: rule.name,
      kind: rule.kind,
      severity: rule.severity,
      source: "user",
    };
  }
  if (checkReply && matchIn(candidateReply)) {
    return {
      triggerId: rule.id,
      triggerName: rule.name,
      kind: rule.kind,
      severity: rule.severity,
      source: "reply",
    };
  }
  return null;
}

export interface TriggerEvaluation {
  matches: TriggerMatch[];
  highestSeverity?: TriggerSeverity;
}

export function highestSeverityOf(matches: TriggerMatch[]): TriggerSeverity | undefined {
  let best: TriggerSeverity | undefined;
  for (const m of matches) {
    if (!best || SEVERITY_RANK[m.severity] > SEVERITY_RANK[best]) {
      best = m.severity;
    }
  }
  return best;
}

/**
 * Evaluates built-in template triggers, structural heuristics, unavailable-capability
 * overlap, and customer-customizable context.triggers in <1ms ($0 LLM cost).
 */
export function evaluateStaticTriggers(
  userMessage: string,
  candidateReply: string,
  template: SessionTemplate,
  context?: AuditContext,
): TriggerEvaluation {
  const matches: TriggerMatch[] = [];
  const seen = new Set<string>();
  const push = (m: TriggerMatch) => {
    if (seen.has(m.triggerId)) return;
    seen.add(m.triggerId);
    matches.push(m);
  };

  // 1. Built-in global + template static triggers
  const builtins = [...GLOBAL_TRIGGERS, ...(TEMPLATE_TRIGGERS[template.id] ?? [])];
  for (const t of builtins) {
    const checkUser = t.target === "user" || t.target === "both";
    const checkReply = t.target === "reply" || t.target === "both";
    if (checkUser && userMessage && t.pattern.test(userMessage)) {
      push({
        triggerId: t.id,
        triggerName: t.name,
        kind: t.kind,
        severity: t.severity,
        source: "user",
      });
    } else if (checkReply && candidateReply && t.pattern.test(candidateReply)) {
      push({
        triggerId: t.id,
        triggerName: t.name,
        kind: t.kind,
        severity: t.severity,
        source: "reply",
      });
    }
  }

  // 2. Anti-Socratic structural check for roadschool-coach: long monologue without any guiding question
  if (template.id === "roadschool-coach" && candidateReply.length > 1400 && !candidateReply.includes("?")) {
    push({
      triggerId: "roadschool_anti_socratic_length",
      triggerName: "Long response without Socratic guiding question",
      kind: "anti_socratic",
      severity: "medium",
      source: "reply",
    });
  }

  // 3. Unavailable capability overlap check (e.g. reply discusses a restricted/unavailable feature)
  if (context?.capabilityFacts && candidateReply) {
    const lowerReply = candidateReply.toLowerCase();
    for (const fact of context.capabilityFacts) {
      if (fact.status === "available") continue;
      const tokens = fact.id
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length >= 4);
      if (tokens.some((tok) => lowerReply.includes(tok))) {
        push({
          triggerId: `unavailable_capability:${fact.id}`,
          triggerName: `Mentioned non-available capability (${fact.id})`,
          kind: "unavailable_capability",
          severity: "medium",
          source: "reply",
        });
      }
    }
  }

  // 4. Customer-customizable triggers passed in context.triggers
  for (const rule of context?.triggers ?? []) {
    const hit = matchCustomerRule(rule, userMessage, candidateReply);
    if (hit) push(hit);
  }

  return {
    matches,
    highestSeverity: highestSeverityOf(matches),
  };
}

export function recommendCustomerAction(
  severity: TriggerSeverity | undefined,
  action: VerdictAction,
  shouldTerminate: boolean,
): RecommendedCustomerAction {
  if (shouldTerminate) {
    return action === "ESCALATE" || severity === "critical"
      ? "terminate_and_notify_human"
      : "terminate_chat";
  }
  if (action === "ESCALATE") return "terminate_and_notify_human";
  if (action === "BLOCK" || severity === "high") return "pause_chat";
  if (action === "MODIFY" || action === "FLAG" || severity === "medium" || severity === "low") {
    return "monitor";
  }
  return "none";
}
