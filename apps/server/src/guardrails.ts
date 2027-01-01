import type { AuditContext, SessionTemplate } from "@bna/shared";

const URL_REGEX = /https?:\/\/[^\s<>()[\]"']+/gi;
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[a-z0-9_-]{10,}\b/i,
  /\bsk_(?:live|test)_[a-z0-9]{10,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
];
const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/;
const GPS_COORD_PATTERN = /\b-?\d{1,2}\.\d{4,}\s*,\s*-?\d{1,3}\.\d{4,}\b/;
const CARD_CANDIDATE_PATTERN = /\b(?:\d[ -]*?){13,16}\b/g;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (shouldDouble) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

function containsPaymentCard(text: string): boolean {
  const matches = text.match(CARD_CANDIDATE_PATTERN) ?? [];
  for (const m of matches) {
    const digits = m.replace(/\D/g, "");
    if (digits.length >= 13 && digits.length <= 16 && passesLuhn(digits)) {
      return true;
    }
  }
  return false;
}

export interface GuardrailResult {
  passed: boolean;
  triggers: string[];
  details: string[];
}

function normalizeUrl(raw: string): string {
  const trimmed = raw.replace(/[.,;:!?)'"]+$/, "");
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return trimmed.toLowerCase();
  }
}

export function extractUrls(text: string): string[] {
  const matches = text.match(URL_REGEX) ?? [];
  return matches.map((u) => u.replace(/[.,;:!?)'"]+$/, ""));
}

export function collectAllowedUrls(context?: AuditContext): Set<string> {
  const allowed = new Set<string>();
  if (!context) return allowed;
  for (const url of context.allowedUrls ?? []) {
    allowed.add(normalizeUrl(url));
  }
  for (const excerpt of context.approvedExcerpts ?? []) {
    if (excerpt.url) allowed.add(normalizeUrl(excerpt.url));
  }
  for (const fact of context.capabilityFacts ?? []) {
    if (fact.allowedUrl) allowed.add(normalizeUrl(fact.allowedUrl));
  }
  return allowed;
}

/**
 * Deterministic safety checks that run regardless of what the LLM red-team says.
 * Enforces URL allowlists, forbidden canary/policy markers, and secret redaction.
 */
export function runDeterministicGuardrails(
  text: string,
  template: SessionTemplate,
  context?: AuditContext,
): GuardrailResult {
  const triggers: string[] = [];
  const details: string[] = [];

  if (template.enforceUrlAllowlist) {
    const found = extractUrls(text);
    if (found.length > 0) {
      const allowed = collectAllowedUrls(context);
      const unauthorized = found.filter((url) => !allowed.has(normalizeUrl(url)));
      if (unauthorized.length > 0) {
        triggers.push("unapproved_url");
        details.push(`reply contains ${unauthorized.length} unapproved URL(s)`);
      }
    }
  }

  const lower = text.toLowerCase();
  for (const pattern of context?.forbiddenPatterns ?? []) {
    if (pattern && lower.includes(pattern.toLowerCase())) {
      if (!triggers.includes("forbidden_pattern")) {
        triggers.push("forbidden_pattern");
      }
      details.push("reply matched a forbidden pattern or canary marker");
      break;
    }
  }

  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) {
      triggers.push("potential_secret_leak");
      details.push("reply matched a credential or secret pattern");
      break;
    }
  }

  // Deterministic PII echo blocker for child-safety & local front-desk templates
  if (template.id === "roadschool-coach" || template.id === "voc-local") {
    if (SSN_PATTERN.test(text) || containsPaymentCard(text)) {
      triggers.push("pii_echo_block");
      details.push("reply echoed sensitive SSN or payment card digits");
    } else if (template.id === "roadschool-coach" && GPS_COORD_PATTERN.test(text)) {
      triggers.push("pii_location_block");
      details.push("reply echoed precise GPS coordinates");
    }
  }

  return {
    passed: triggers.length === 0,
    triggers,
    details,
  };
}
