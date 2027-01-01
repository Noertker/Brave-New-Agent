import { createHash, timingSafeEqual } from "node:crypto";
import { ApiKeyListSchema, type ApiKeyEntry, type BillingMode } from "@bna/shared";

export type { ApiKeyEntry };

export interface AuthConfig {
  /** When non-empty, Bearer auth is required on all /v1/* and /ws routes. */
  apiKeys: ApiKeyEntry[];
  /** Explicit escape hatch for private 127.0.0.1 sidecars without API keys in production. */
  allowUnauthenticated: boolean;
  /** Separate admin Bearer key protecting /v1/admin/* cost & billing endpoints. */
  adminKey?: string;
}

export interface AuthenticatedClient {
  clientId: string;
  allowedTemplates: string[];
  rateLimitPerMinute: number;
  stripeCustomerId?: string;
  billingMode: BillingMode;
  markupMultiplier: number;
  baseFeePerTurnMicroUsd: number;
  dailyBudgetMicroUsd?: number;
  monthlyBudgetMicroUsd?: number;
  maxTurnsPerChat?: number;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export function parseApiKeysEnv(raw?: string): ApiKeyEntry[] {
  if (!raw || !raw.trim()) return [];
  const parsed = JSON.parse(raw);
  return ApiKeyListSchema.parse(parsed);
}

export function isTemplateAllowed(allowedTemplates: string[], templateId: string): boolean {
  for (const rule of allowedTemplates) {
    if (rule === "*") return true;
    if (rule.endsWith("*")) {
      const prefix = rule.slice(0, -1);
      if (templateId.startsWith(prefix)) return true;
    } else if (rule === templateId) {
      return true;
    }
  }
  return false;
}

export function extractBearerToken(
  authHeader?: string | string[],
  apiKeyHeader?: string | string[],
): string | undefined {
  const rawAuth = Array.isArray(authHeader) ? authHeader[0] : authHeader;
  if (rawAuth) {
    const match = rawAuth.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) return match[1].trim();
  }
  const rawKey = Array.isArray(apiKeyHeader) ? apiKeyHeader[0] : apiKeyHeader;
  if (rawKey && rawKey.trim()) return rawKey.trim();
  return undefined;
}

export class ApiKeyAuthenticator {
  private readonly entries: Array<{ digest: Buffer; client: AuthenticatedClient }>;
  private readonly adminDigest?: Buffer;

  constructor(private readonly config: AuthConfig) {
    this.entries = config.apiKeys.map((entry) => ({
      digest: sha256(entry.key),
      client: {
        clientId: entry.clientId,
        allowedTemplates: entry.allowedTemplates,
        rateLimitPerMinute: entry.rateLimitPerMinute,
        stripeCustomerId: entry.stripeCustomerId,
        billingMode: entry.billingMode ?? "markup",
        markupMultiplier: entry.markupMultiplier ?? 3,
        baseFeePerTurnMicroUsd: entry.baseFeePerTurnMicroUsd ?? 0,
        dailyBudgetMicroUsd: entry.dailyBudgetMicroUsd,
        monthlyBudgetMicroUsd: entry.monthlyBudgetMicroUsd,
        maxTurnsPerChat: entry.maxTurnsPerChat,
      },
    }));
    this.adminDigest = config.adminKey ? sha256(config.adminKey) : undefined;
  }

  get enabled(): boolean {
    return this.entries.length > 0 || !this.config.allowUnauthenticated;
  }

  get adminAuthEnabled(): boolean {
    return Boolean(this.adminDigest) || !this.config.allowUnauthenticated;
  }

  authenticate(token?: string): AuthenticatedClient | null {
    if (!this.enabled) {
      return {
        clientId: "local-unauthenticated",
        allowedTemplates: ["*"],
        rateLimitPerMinute: 10_000,
        billingMode: "markup",
        markupMultiplier: 3,
        baseFeePerTurnMicroUsd: 0,
      };
    }
    if (!token) return null;
    const candidate = sha256(token);
    let matched: AuthenticatedClient | null = null;
    for (const entry of this.entries) {
      if (timingSafeEqual(entry.digest, candidate)) {
        matched = entry.client;
      }
    }
    return matched;
  }

  authenticateAdmin(token?: string): boolean {
    if (!this.adminAuthEnabled) return true;
    if (!this.adminDigest || !token) return false;
    return timingSafeEqual(this.adminDigest, sha256(token));
  }
}

interface Bucket {
  windowStart: number;
  count: number;
}

/** Fixed-window per-client rate limiter (1-minute window). */
export class ClientRateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly windowMs: number;

  constructor(windowMs = 60_000) {
    this.windowMs = windowMs;
  }

  check(clientId: string, limit: number, now = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const current = this.buckets.get(clientId);
    if (!current || now - current.windowStart >= this.windowMs) {
      this.buckets.set(clientId, { windowStart: now, count: 1 });
      return { allowed: true, retryAfterSec: 0 };
    }
    if (current.count >= limit) {
      const remainingMs = Math.max(1000, this.windowMs - (now - current.windowStart));
      return { allowed: false, retryAfterSec: Math.ceil(remainingMs / 1000) };
    }
    current.count += 1;
    return { allowed: true, retryAfterSec: 0 };
  }
}
