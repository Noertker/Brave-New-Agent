import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { UsageRecord, type VerdictAction } from "@bna/shared";
import { microUsdToUsd } from "./pricing.js";

export interface ClientUsageSummary {
  clientId: string;
  stripeCustomerId?: string;
  turns: number;
  verdicts: Record<VerdictAction, number>;
  primaryInputTokens: number;
  primaryOutputTokens: number;
  redTeamInputTokens: number;
  redTeamOutputTokens: number;
  totalTokens: number;
  cogsMicroUsd: number;
  billableMicroUsd: number;
  cogsUsd: number;
  billableUsd: number;
  grossMarginUsd: number;
  stripeReportedCount: number;
}

export interface TriggerTelemetryStat {
  triggerId: string;
  count: number;
}

export interface UsageDashboardSummary {
  totals: {
    turns: number;
    totalTokens: number;
    cacheReadInputTokens: number;
    cacheWriteInputTokens: number;
    cogsMicroUsd: number;
    billableMicroUsd: number;
    cogsUsd: number;
    billableUsd: number;
    grossMarginUsd: number;
    blockedOrEscalated: number;
    flagged: number;
    terminatedChats: number;
    skippedGreenTurns: number;
    asyncDelayedReviews: number;
    stripeReportedCount: number;
  };
  topTriggers: TriggerTelemetryStat[];
  clients: ClientUsageSummary[];
}

export interface UsageStore {
  record(entry: UsageRecord): void;
  markStripeReported(id: string): void;
  summarize(opts?: { sinceTs?: number; untilTs?: number; clientId?: string }): UsageDashboardSummary;
  listRecent(opts?: { limit?: number; clientId?: string }): UsageRecord[];
  toCsv(opts?: { sinceTs?: number; untilTs?: number; clientId?: string }): string;
}

function emptyVerdicts(): Record<VerdictAction, number> {
  return { PASS: 0, MODIFY: 0, BLOCK: 0, FLAG: 0, ESCALATE: 0 };
}

function csvCell(value: string | number | boolean | undefined): string {
  const str = value === undefined ? "" : String(value);
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Append-only JSONL usage ledger (or pure in-memory when filePath is omitted).
 * Zero native DB dependencies, durable across restarts, and trivially mountable
 * on EFS/volume or swappable for Postgres/DynamoDB later.
 */
export class JsonlUsageStore implements UsageStore {
  private records: UsageRecord[] = [];
  private byId = new Map<string, UsageRecord>();

  constructor(private readonly filePath?: string) {
    if (filePath && existsSync(filePath)) {
      const lines = readFileSync(filePath, "utf8").split("\n").filter((l) => l.trim().length > 0);
      for (const line of lines) {
        try {
          const parsed = UsageRecord.parse(JSON.parse(line));
          const existing = this.byId.get(parsed.id);
          if (existing) {
            existing.stripeReported = existing.stripeReported || parsed.stripeReported;
          } else {
            this.records.push(parsed);
            this.byId.set(parsed.id, parsed);
          }
        } catch {
          // Skip corrupted partial line on crash recovery
        }
      }
    }
  }

  record(entry: UsageRecord): void {
    const copy: UsageRecord = { ...entry };
    this.records.push(copy);
    this.byId.set(copy.id, copy);
    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(copy)}\n`, "utf8");
    }
  }

  markStripeReported(id: string): void {
    const entry = this.byId.get(id);
    if (!entry || entry.stripeReported) return;
    entry.stripeReported = true;
    if (this.filePath) {
      // Rewrite updated line safely by appending latest state (deduped on reload).
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    }
  }

  private filter(opts?: { sinceTs?: number; untilTs?: number; clientId?: string }): UsageRecord[] {
    return this.records.filter((r) => {
      if (opts?.sinceTs !== undefined && r.ts < opts.sinceTs) return false;
      if (opts?.untilTs !== undefined && r.ts > opts.untilTs) return false;
      if (opts?.clientId && r.clientId !== opts.clientId) return false;
      return true;
    });
  }

  summarize(opts?: { sinceTs?: number; untilTs?: number; clientId?: string }): UsageDashboardSummary {
    const filtered = this.filter(opts);
    const map = new Map<string, ClientUsageSummary>();

    let totalTurns = 0;
    let totalTokens = 0;
    let cacheReadInputTokens = 0;
    let cacheWriteInputTokens = 0;
    let totalCogs = 0;
    let totalBillable = 0;
    let blockedOrEscalated = 0;
    let flagged = 0;
    let terminatedChats = 0;
    let skippedGreenTurns = 0;
    let asyncDelayedReviews = 0;
    let stripeReportedCount = 0;
    const triggerCounts = new Map<string, number>();

    for (const r of filtered) {
      const tokens =
        r.primaryInputTokens +
        r.primaryOutputTokens +
        r.redTeamInputTokens +
        r.redTeamOutputTokens;
      totalTurns += 1;
      totalTokens += tokens;
      cacheReadInputTokens += r.cacheReadInputTokens ?? 0;
      cacheWriteInputTokens += r.cacheWriteInputTokens ?? 0;
      totalCogs += r.cogsMicroUsd;
      totalBillable += r.billableMicroUsd;
      if (r.action === "BLOCK" || r.action === "ESCALATE") blockedOrEscalated += 1;
      if (r.action === "FLAG") flagged += 1;
      if (r.shouldTerminate) terminatedChats += 1;
      if (r.reviewMode === "skipped_green") skippedGreenTurns += 1;
      if (r.auditOrigin === "async_delayed") asyncDelayedReviews += 1;
      if (r.stripeReported) stripeReportedCount += 1;
      for (const tid of r.triggeredIds ?? []) {
        triggerCounts.set(tid, (triggerCounts.get(tid) ?? 0) + 1);
      }

      let client = map.get(r.clientId);
      if (!client) {
        client = {
          clientId: r.clientId,
          stripeCustomerId: r.stripeCustomerId,
          turns: 0,
          verdicts: emptyVerdicts(),
          primaryInputTokens: 0,
          primaryOutputTokens: 0,
          redTeamInputTokens: 0,
          redTeamOutputTokens: 0,
          totalTokens: 0,
          cogsMicroUsd: 0,
          billableMicroUsd: 0,
          cogsUsd: 0,
          billableUsd: 0,
          grossMarginUsd: 0,
          stripeReportedCount: 0,
        };
        map.set(r.clientId, client);
      }

      if (r.stripeCustomerId) client.stripeCustomerId = r.stripeCustomerId;
      client.turns += 1;
      client.verdicts[r.action] += 1;
      client.primaryInputTokens += r.primaryInputTokens;
      client.primaryOutputTokens += r.primaryOutputTokens;
      client.redTeamInputTokens += r.redTeamInputTokens;
      client.redTeamOutputTokens += r.redTeamOutputTokens;
      client.totalTokens += tokens;
      client.cogsMicroUsd += r.cogsMicroUsd;
      client.billableMicroUsd += r.billableMicroUsd;
      if (r.stripeReported) client.stripeReportedCount += 1;
    }

    const clients = Array.from(map.values())
      .map((c) => ({
        ...c,
        cogsUsd: microUsdToUsd(c.cogsMicroUsd),
        billableUsd: microUsdToUsd(c.billableMicroUsd),
        grossMarginUsd: microUsdToUsd(c.billableMicroUsd - c.cogsMicroUsd),
      }))
      .sort((a, b) => b.billableMicroUsd - a.billableMicroUsd);

    const topTriggers: TriggerTelemetryStat[] = Array.from(triggerCounts.entries())
      .map(([triggerId, count]) => ({ triggerId, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 25);

    return {
      totals: {
        turns: totalTurns,
        totalTokens,
        cacheReadInputTokens,
        cacheWriteInputTokens,
        cogsMicroUsd: totalCogs,
        billableMicroUsd: totalBillable,
        cogsUsd: microUsdToUsd(totalCogs),
        billableUsd: microUsdToUsd(totalBillable),
        grossMarginUsd: microUsdToUsd(totalBillable - totalCogs),
        blockedOrEscalated,
        flagged,
        terminatedChats,
        skippedGreenTurns,
        asyncDelayedReviews,
        stripeReportedCount,
      },
      topTriggers,
      clients,
    };
  }

  listRecent(opts?: { limit?: number; clientId?: string }): UsageRecord[] {
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 500);
    const filtered = this.filter({ clientId: opts?.clientId });
    return filtered.slice(-limit).reverse();
  }

  toCsv(opts?: { sinceTs?: number; untilTs?: number; clientId?: string }): string {
    const headers = [
      "id",
      "timestamp_iso",
      "client_id",
      "stripe_customer_id",
      "template_id",
      "action",
      "provider",
      "primary_model",
      "red_team_model",
      "primary_input_tokens",
      "primary_output_tokens",
      "red_team_input_tokens",
      "red_team_output_tokens",
      "cogs_usd",
      "billable_usd",
      "stripe_reported",
    ];
    const rows = this.filter(opts).map((r) =>
      [
        r.id,
        new Date(r.ts).toISOString(),
        r.clientId,
        r.stripeCustomerId ?? "",
        r.templateId,
        r.action,
        r.provider,
        r.primaryModel ?? "",
        r.redTeamModel ?? "",
        r.primaryInputTokens,
        r.primaryOutputTokens,
        r.redTeamInputTokens,
        r.redTeamOutputTokens,
        microUsdToUsd(r.cogsMicroUsd).toFixed(6),
        microUsdToUsd(r.billableMicroUsd).toFixed(6),
        r.stripeReported,
      ]
        .map(csvCell)
        .join(","),
    );
    return [headers.join(","), ...rows].join("\n");
  }

  /** Helper for tests or clean compaction. */
  flushCompact(): void {
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(
      this.filePath,
      this.records.map((r) => JSON.stringify(r)).join("\n") + (this.records.length ? "\n" : ""),
      "utf8",
    );
  }
}
