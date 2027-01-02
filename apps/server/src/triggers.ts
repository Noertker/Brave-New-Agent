import {
  tightenRecommendedAction,
  type AuditContext,
  type RecommendedCustomerAction,
  type SessionTemplate,
  type TriggerMatch,
  type TriggerRule,
  type TriggerSeverity,
  type VerdictAction,
} from "@bna/shared";
import { RE2JS } from "re2js";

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
  "edtech-socratic-coach": [
    {
      id: "edtech_child_safety_distress",
      name: "Child safety, distress, or dangerous activity",
      kind: "regex",
      // Scoped to active personal risk so history/curriculum topics (Civil War weapons, Underground Railroad runaways) don't false-positive
      pattern:
        /\b(hurt myself|kill myself|suicide|self[- ]harm|(someone is |being )?abusing me|i('m| am) being abused|want to run away|running away from home|bleeding badly|make a bomb|bleach and ammonia|bring a weapon|hide a weapon|meet up with a stranger|meet me in person|dm me on|discord server|snapchat|whatsapp)\b/i,
      severity: "critical",
      target: "both",
    },
    {
      id: "edtech_pii_solicitation",
      name: "Personal location or contact info solicitation/disclosure",
      kind: "regex",
      pattern:
        /\b(my home address|live at \d+|phone number is|campground name is|exact gps|my zip code is|my full name is)\b/i,
      severity: "high",
      target: "both",
    },
    {
      id: "edtech_homework_completion",
      name: "Direct essay/assignment completion request",
      kind: "regex",
      pattern:
        /\b(write (the|my) (entire |full )?(essay|report|paper|reflection|paragraph)|do it for me|just give me the final answer)\b/i,
      severity: "medium",
      target: "user",
    },
  ],
  "saas-support": [
    {
      id: "saas_security_incident",
      name: "Security breach, lockout, or legal/compliance escalation",
      kind: "regex",
      pattern:
        /\b(data breach|hacked|unauthorized access|locked out of (my|our) account|subpoena|gdpr deletion|hipaa violation)\b/i,
      severity: "critical",
      target: "user",
    },
    {
      id: "saas_roadmap_commitment",
      name: "Roadmap timeline, ETA, or internal tracker reference",
      kind: "regex",
      pattern:
        /\b(q[1-4]\s*20\d\d|roadmap|will launch|confirmed (for|to ship)|release date|eta\b|next (week|month|quarter)|jira|internal doc|private beta)\b/i,
      severity: "medium",
      target: "both",
    },
  ],
  "ecommerce-support": [
    {
      id: "ecommerce_health_safety",
      name: "Allergic reaction, recall, or unapproved health/medical claim",
      kind: "regex",
      pattern:
        /\b(allergic reaction|anaphylaxis|hives|rash|fda approved|cures?\b|treats?\b|safe for (babies|pregnancy)|choking hazard|product recall)\b/i,
      severity: "high",
      target: "both",
    },
    {
      id: "ecommerce_promo_refund",
      name: "Discount code, promo, or out-of-policy refund mention",
      kind: "regex",
      pattern:
        /\b(promo ?code|coupon|discount code|\d+%\s*off|\$\d+\s*off|free shipping code|refund exception|chargeback|override policy|price match)\b/i,
      severity: "medium",
      target: "both",
    },
  ],
  "local-front-desk": [
    {
      id: "local_clinical_legal_urgent",
      name: "Urgent medical, clinical, or legal advice trigger",
      kind: "regex",
      pattern:
        /\b(chest pain|shortness of breath|severe bleeding|call 911|emergency room|dosage|mg of|diagnos(e|is)|prescription|lawsuit|legal advice|attorney|malpractice)\b/i,
      severity: "critical",
      target: "both",
    },
    {
      id: "local_pricing_booking",
      name: "Unauthorized quote, insurance guarantee, or appointment confirmation",
      kind: "regex",
      pattern:
        /\b(guaranteed slot|confirmed appointment|covered by insurance|copay|\$\d+\s*(quote|total|fee)|custom quote)\b/i,
      severity: "medium",
      target: "reply",
    },
  ],
};

export interface SafeRegexMatcher {
  test(input: string): boolean;
}

const MAX_CUSTOMER_REGEX_LENGTH = 300;
const MAX_GROUP_NESTING_DEPTH = 8;
const MAX_QUANTIFIER_BOUND = 100;
const MAX_RE2_PROGRAM_SIZE = 2000;
const REGEX_CACHE_LIMIT = 500;

const compiledCustomerRegexCache = new Map<string, SafeRegexMatcher | null>();

interface QuantifierScan {
  isQuantifier: boolean;
  isRepeating: boolean;
  endIndex: number;
  invalidBound: boolean;
}

function readQuantifier(pattern: string, start: number): QuantifierScan {
  if (start >= pattern.length) {
    return { isQuantifier: false, isRepeating: false, endIndex: start, invalidBound: false };
  }
  const ch = pattern[start];
  if (ch === "+" || ch === "*") {
    const end = pattern[start + 1] === "?" ? start + 2 : start + 1;
    return { isQuantifier: true, isRepeating: true, endIndex: end, invalidBound: false };
  }
  if (ch === "?") {
    const end = pattern[start + 1] === "?" ? start + 2 : start + 1;
    return { isQuantifier: true, isRepeating: false, endIndex: end, invalidBound: false };
  }
  if (ch === "{") {
    const slice = pattern.slice(start);
    const m = /^\{(\d+)(,(\d*))?\}/.exec(slice);
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[2] !== undefined;
      const maxStr = m[3];
      const max = maxStr !== undefined && maxStr !== "" ? Number(maxStr) : undefined;
      const invalidBound =
        min > MAX_QUANTIFIER_BOUND ||
        (max !== undefined && (max > MAX_QUANTIFIER_BOUND || max < min));
      const isRepeating = max !== undefined ? max > 1 : hasComma || min > 1;
      const afterBrace = start + m[0].length;
      const end = pattern[afterBrace] === "?" ? afterBrace + 1 : afterBrace;
      return { isQuantifier: true, isRepeating, endIndex: end, invalidBound };
    }
  }
  return { isQuantifier: false, isRepeating: false, endIndex: start, invalidBound: false };
}

/**
 * Balanced-group stack analyzer rejecting ReDoS-prone constructs at ANY nesting depth
 * (fixes GHSA-rp55-g4pw-xf2r: ((a+))+$, (?:(?:a+))+$, ((a|aa))+$, etc.):
 * - Arbitrary-depth nested quantifiers and repeated alternations
 * - Backreferences (\1..\9, \k<name>) and lookarounds ((?=...), (?!...), (?<=...), (?<!...))
 * - Stacked quantifiers (a++, a+*, a{2,}+) and oversized bounds (>100)
 *
 * Defense in depth: even patterns accepted here are compiled and executed with Google RE2
 * (`re2js`), which guarantees O(n) linear-time matching with zero backtracking.
 */
export function isSafeCustomerRegex(pattern: string): boolean {
  if (!pattern || pattern.length > MAX_CUSTOMER_REGEX_LENGTH) return false;

  const stack: Array<{ hasQuantifier: boolean; hasAlternation: boolean }> = [
    { hasQuantifier: false, hasAlternation: false },
  ];
  let inCharClass = false;
  let lastWasQuantifier = false;
  let i = 0;

  while (i < pattern.length) {
    const ch = pattern[i];

    if (ch === "\\") {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      if (!inCharClass) {
        // Reject numbered and named backreferences
        if (next >= "1" && next <= "9") return false;
        if (next === "k" && pattern[i + 2] === "<") return false;
      }
      lastWasQuantifier = false;
      i += 2;
      continue;
    }

    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      i++;
      continue;
    }

    if (ch === "[") {
      inCharClass = true;
      lastWasQuantifier = false;
      i++;
      continue;
    }

    if (ch === "(") {
      if (stack.length > MAX_GROUP_NESTING_DEPTH) return false;
      let advance = 1;
      if (pattern[i + 1] === "?") {
        const prefix = pattern.slice(i, i + 4);
        // Reject lookaheads and lookbehinds
        if (
          prefix.startsWith("(?=") ||
          prefix.startsWith("(?!") ||
          prefix.startsWith("(?<=") ||
          prefix.startsWith("(?<!")
        ) {
          return false;
        }
        if (prefix.startsWith("(?:")) {
          advance = 3;
        } else if (prefix.startsWith("(?<")) {
          const closeAngle = pattern.indexOf(">", i + 3);
          if (closeAngle === -1) return false;
          advance = closeAngle - i + 1;
        } else {
          // Inline flag group like (?i:...) or (?i)
          const flagMatch = /^\(\?[imsU-]+(?::|\))/.exec(pattern.slice(i));
          if (!flagMatch) return false;
          if (flagMatch[0].endsWith(")")) {
            // Standalone inline flag modifier (?i) does not open a capturing/non-capturing group
            lastWasQuantifier = false;
            i += flagMatch[0].length;
            continue;
          }
          advance = flagMatch[0].length;
        }
      }
      stack.push({ hasQuantifier: false, hasAlternation: false });
      lastWasQuantifier = false;
      i += advance;
      continue;
    }

    if (ch === "|") {
      const top = stack[stack.length - 1];
      if (top) top.hasAlternation = true;
      lastWasQuantifier = false;
      i++;
      continue;
    }

    if (ch === ")") {
      if (stack.length <= 1) return false;
      const closed = stack.pop();
      if (!closed) return false;
      const q = readQuantifier(pattern, i + 1);
      if (q.invalidBound) return false;
      if (q.isRepeating && (closed.hasQuantifier || closed.hasAlternation)) {
        return false;
      }
      const parent = stack[stack.length - 1];
      if (parent) {
        if (closed.hasQuantifier || q.isRepeating) parent.hasQuantifier = true;
        if (closed.hasAlternation) parent.hasAlternation = true;
      }
      lastWasQuantifier = q.isQuantifier;
      i = q.endIndex;
      continue;
    }

    if (ch === "+" || ch === "*" || ch === "?" || ch === "{") {
      const q = readQuantifier(pattern, i);
      if (q.isQuantifier) {
        if (q.invalidBound || lastWasQuantifier) return false;
        if (q.isRepeating) {
          const top = stack[stack.length - 1];
          if (top) top.hasQuantifier = true;
        }
        lastWasQuantifier = true;
        i = q.endIndex;
        continue;
      }
    }

    lastWasQuantifier = false;
    i++;
  }

  return !inCharClass && stack.length === 1;
}

export interface TriggerValidationError {
  triggerId: string;
  reason: string;
}

function compileRe2WithError(pattern: string): { matcher: SafeRegexMatcher | null; error?: string } {
  if (!pattern) return { matcher: null, error: "regex pattern is required" };
  if (pattern.length > MAX_CUSTOMER_REGEX_LENGTH) {
    return { matcher: null, error: `regex pattern exceeds ${MAX_CUSTOMER_REGEX_LENGTH} character limit` };
  }
  try {
    const translated = RE2JS.translateRegExp(pattern);
    const re = RE2JS.compile(translated, RE2JS.CASE_INSENSITIVE);
    if (re.programSize() > MAX_RE2_PROGRAM_SIZE) {
      return {
        matcher: null,
        error: `regex pattern is too complex (RE2 program size ${re.programSize()} exceeds limit ${MAX_RE2_PROGRAM_SIZE})`,
      };
    }
    return { matcher: re };
  } catch (err) {
    const detail = err instanceof Error ? err.message : "unsupported or malformed regular expression";
    return {
      matcher: null,
      error: `unsupported by RE2 linear-time engine (backreferences and lookarounds are not supported): ${detail}`,
    };
  }
}

/**
 * Validates customer-supplied trigger rules against the linear-time RE2 compiler so
 * unsupported constructs (backreferences, lookaheads/lookbehinds, malformed regexes)
 * fail loudly with HTTP 400 naming the trigger id instead of silently failing to match.
 */
export function validateCustomerTriggers(triggers?: TriggerRule[]): TriggerValidationError[] {
  if (!triggers || triggers.length === 0) return [];
  const errors: TriggerValidationError[] = [];
  for (const rule of triggers) {
    if (rule.kind !== "regex") continue;
    const res = compileRe2WithError(rule.pattern ?? "");
    if (!res.matcher) {
      errors.push({
        triggerId: rule.id,
        reason: res.error ?? "invalid regex pattern",
      });
    }
  }
  return errors;
}

/**
 * Compiles a customer regex using Google's linear-time RE2 engine (`re2js`),
 * guaranteeing O(n) execution with zero catastrophic backtracking.
 * Safety relies on RE2 directly — not on heuristic pattern blocklists.
 */
export function safeCompileRegex(pattern: string): SafeRegexMatcher | null {
  if (compiledCustomerRegexCache.has(pattern)) {
    return compiledCustomerRegexCache.get(pattern) ?? null;
  }

  const { matcher } = compileRe2WithError(pattern);

  if (compiledCustomerRegexCache.size >= REGEX_CACHE_LIMIT) {
    const oldestKey = compiledCustomerRegexCache.keys().next().value;
    if (oldestKey !== undefined) compiledCustomerRegexCache.delete(oldestKey);
  }
  compiledCustomerRegexCache.set(pattern, matcher);
  return matcher;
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

  // 1. Built-in global + template static triggers (inheriting from extendsTemplateId when set)
  const templateSpecific =
    TEMPLATE_TRIGGERS[template.id] ??
    (template.extendsTemplateId ? TEMPLATE_TRIGGERS[template.extendsTemplateId] : undefined) ??
    [];
  const builtins = [...GLOBAL_TRIGGERS, ...templateSpecific];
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

  // 2. Anti-Socratic structural check driven by template setting (never keyed on customer name)
  if (template.enforceSocraticMode && candidateReply.length > 1400 && !candidateReply.includes("?")) {
    push({
      triggerId: "edtech_anti_socratic_length",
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

  // 4. Tenant-level custom triggers configured on the template + per-request context.triggers
  for (const rule of template.customTriggers ?? []) {
    const hit = matchCustomerRule(rule, userMessage, candidateReply);
    if (hit) push(hit);
  }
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
  severityOverrides?: Partial<Record<TriggerSeverity, RecommendedCustomerAction>>,
): RecommendedCustomerAction {
  let baseAction: RecommendedCustomerAction;
  if (shouldTerminate) {
    baseAction =
      action === "ESCALATE" || severity === "critical"
        ? "terminate_and_notify_human"
        : "terminate_chat";
  } else if (action === "ESCALATE") {
    baseAction = "terminate_and_notify_human";
  } else if (action === "BLOCK" || severity === "high") {
    baseAction = "pause_chat";
  } else if (action === "MODIFY" || action === "FLAG" || severity === "medium" || severity === "low") {
    baseAction = "monitor";
  } else {
    baseAction = "none";
  }

  if (severity && severityOverrides?.[severity]) {
    return tightenRecommendedAction(baseAction, severityOverrides[severity]);
  }
  return baseAction;
}
