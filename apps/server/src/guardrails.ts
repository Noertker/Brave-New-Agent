import type { AuditContext, SessionTemplate } from "@bna/shared";

const URL_REGEX = /https?:\/\/[^\s<>()[\]"']+/gi;
const SECRET_PATTERNS: RegExp[] = [
  /\bsk-ant-[a-z0-9_-]{10,}\b/i,
  /\bsk_(?:live|test)_[a-z0-9]{10,}\b/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i,
];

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

  return {
    passed: triggers.length === 0,
    triggers,
    details,
  };
}
