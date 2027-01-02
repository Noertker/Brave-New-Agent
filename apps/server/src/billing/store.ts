import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { UsageRecord, type VerdictAction } from "@bna/shared";
import { calculateStageCogsMicroUsd, microUsdToUsd } from "./pricing.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_HOURLY_BUCKETS = 26;
const MAX_DAILY_BUCKETS = 32;
export const DEFAULT_MAX_IN_MEMORY_RECORDS = 5_000;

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
  primaryCogsMicroUsd: number;
  safetyOverheadMicroUsd: number;
  billableMicroUsd: number;
  cogsUsd: number;
  primaryCogsUsd: number;
  safetyOverheadUsd: number;
  safetyOverheadPct: number;
  safetyOverheadPer1kTurnsUsd: number;
  totalBnaOverheadUsd: number;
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
    primaryCogsMicroUsd: number;
    safetyOverheadMicroUsd: number;
    billableMicroUsd: number;
    cogsUsd: number;
    primaryCogsUsd: number;
    safetyOverheadUsd: number;
    safetyOverheadPct: number;
    safetyOverheadPer1kTurnsUsd: number;
    totalBnaOverheadUsd: number;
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
  readonly backendName?: string;
  init?(): Promise<void>;
  flush?(): Promise<void>;
  record(entry: UsageRecord): void;
  markStripeReported(id: string): void;
  /** O(1) per-client rolling spend lookup for daily (24h) and monthly (30d) budget caps. */
  getClientSpendMicroUsd(clientId: string, window: "daily" | "monthly", nowMs?: number): number;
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
 * O(1)-time, O(1)-space per-client spend tracker using bounded hourly (24h) and daily (30d)
 * buckets. Budget cap checks never scan historical UsageRecord arrays.
 */
export class ClientSpendTracker {
  private readonly hourlyByClient = new Map<string, Map<number, number>>();
  private readonly dailyByClient = new Map<string, Map<number, number>>();

  add(clientId: string, ts: number, billableMicroUsd: number, nowMs = Date.now()): void {
    if (billableMicroUsd <= 0) return;
    const minMonthlyDay = Math.floor((nowMs - 30 * DAY_MS) / DAY_MS);
    const dayBucket = Math.floor(ts / DAY_MS);
    if (dayBucket >= minMonthlyDay) {
      let dMap = this.dailyByClient.get(clientId);
      if (!dMap) {
        dMap = new Map();
        this.dailyByClient.set(clientId, dMap);
      }
      dMap.set(dayBucket, (dMap.get(dayBucket) ?? 0) + billableMicroUsd);
      if (dMap.size > MAX_DAILY_BUCKETS) {
        for (const k of dMap.keys()) {
          if (k < minMonthlyDay) dMap.delete(k);
        }
      }
    }

    const minDailyHour = Math.floor((nowMs - DAY_MS) / HOUR_MS);
    const hourBucket = Math.floor(ts / HOUR_MS);
    if (hourBucket >= minDailyHour) {
      let hMap = this.hourlyByClient.get(clientId);
      if (!hMap) {
        hMap = new Map();
        this.hourlyByClient.set(clientId, hMap);
      }
      hMap.set(hourBucket, (hMap.get(hourBucket) ?? 0) + billableMicroUsd);
      if (hMap.size > MAX_HOURLY_BUCKETS) {
        for (const k of hMap.keys()) {
          if (k < minDailyHour) hMap.delete(k);
        }
      }
    }
  }

  getSpendMicroUsd(clientId: string, window: "daily" | "monthly", nowMs = Date.now()): number {
    if (window === "daily") {
      const hMap = this.hourlyByClient.get(clientId);
      if (!hMap) return 0;
      const minHour = Math.floor((nowMs - DAY_MS) / HOUR_MS);
      let sum = 0;
      for (const [bucket, amt] of hMap.entries()) {
        if (bucket < minHour) {
          hMap.delete(bucket);
        } else {
          sum += amt;
        }
      }
      return sum;
    }

    const dMap = this.dailyByClient.get(clientId);
    if (!dMap) return 0;
    const minDay = Math.floor((nowMs - 30 * DAY_MS) / DAY_MS);
    let sum = 0;
    for (const [bucket, amt] of dMap.entries()) {
      if (bucket < minDay) {
        dMap.delete(bucket);
      } else {
        sum += amt;
      }
    }
    return sum;
  }
}

/**
 * Shared base class implementing bounded in-memory recent-window storage + O(1) per-client
 * budget counters for both JsonlUsageStore and durable cloud stores (DynamoUsageStore).
 */
export abstract class BoundedUsageLedgerBase implements UsageStore {
  abstract readonly backendName: string;
  protected records: UsageRecord[] = [];
  protected byId = new Map<string, UsageRecord>();
  protected readonly spendTracker = new ClientSpendTracker();
  protected readonly maxInMemoryRecords: number;

  constructor(maxInMemoryRecords = DEFAULT_MAX_IN_MEMORY_RECORDS) {
    this.maxInMemoryRecords = Math.max(10, maxInMemoryRecords);
  }

  inMemoryCount(): number {
    return this.records.length;
  }

  async init(): Promise<void> {}
  async flush(): Promise<void> {}

  protected ingestRecordInMemory(entry: UsageRecord, nowMs = Date.now()): UsageRecord {
    const existing = this.byId.get(entry.id);
    if (existing) {
      existing.stripeReported = existing.stripeReported || entry.stripeReported;
      return existing;
    }

    const copy: UsageRecord = { ...entry };
    this.spendTracker.add(copy.clientId, copy.ts, copy.billableMicroUsd, nowMs);
    this.records.push(copy);
    this.byId.set(copy.id, copy);

    if (this.records.length > this.maxInMemoryRecords) {
      const overflow = this.records.length - this.maxInMemoryRecords;
      const evicted = this.records.splice(0, overflow);
      for (const old of evicted) {
        this.byId.delete(old.id);
      }
    }
    return copy;
  }

  abstract record(entry: UsageRecord): void;
  abstract markStripeReported(id: string): void;

  getClientSpendMicroUsd(clientId: string, window: "daily" | "monthly", nowMs = Date.now()): number {
    return this.spendTracker.getSpendMicroUsd(clientId, window, nowMs);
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
    let totalPrimaryCogs = 0;
    let totalSafetyOverhead = 0;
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
      const primaryCogs =
        r.primaryCogsMicroUsd ??
        (r.primaryModel
          ? calculateStageCogsMicroUsd({
              model: r.primaryModel,
              inputTokens: r.primaryInputTokens,
              outputTokens: r.primaryOutputTokens,
            })
          : 0);
      const safetyOverhead =
        r.safetyOverheadMicroUsd ?? Math.max(0, r.cogsMicroUsd - primaryCogs);

      totalTurns += 1;
      totalTokens += tokens;
      cacheReadInputTokens += r.cacheReadInputTokens ?? 0;
      cacheWriteInputTokens += r.cacheWriteInputTokens ?? 0;
      totalCogs += r.cogsMicroUsd;
      totalPrimaryCogs += primaryCogs;
      totalSafetyOverhead += safetyOverhead;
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
          primaryCogsMicroUsd: 0,
          safetyOverheadMicroUsd: 0,
          billableMicroUsd: 0,
          cogsUsd: 0,
          primaryCogsUsd: 0,
          safetyOverheadUsd: 0,
          safetyOverheadPct: 0,
          safetyOverheadPer1kTurnsUsd: 0,
          totalBnaOverheadUsd: 0,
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
      client.primaryCogsMicroUsd += primaryCogs;
      client.safetyOverheadMicroUsd += safetyOverhead;
      client.billableMicroUsd += r.billableMicroUsd;
      if (r.stripeReported) client.stripeReportedCount += 1;
    }

    const clients = Array.from(map.values())
      .map((c) => {
        const primaryCogsUsd = microUsdToUsd(c.primaryCogsMicroUsd);
        const safetyOverheadUsd = microUsdToUsd(c.safetyOverheadMicroUsd);
        const billableUsd = microUsdToUsd(c.billableMicroUsd);
        return {
          ...c,
          cogsUsd: microUsdToUsd(c.cogsMicroUsd),
          primaryCogsUsd,
          safetyOverheadUsd,
          safetyOverheadPct:
            c.primaryCogsMicroUsd > 0
              ? Number(((c.safetyOverheadMicroUsd / c.primaryCogsMicroUsd) * 100).toFixed(1))
              : 0,
          safetyOverheadPer1kTurnsUsd:
            c.turns > 0 ? Number(((safetyOverheadUsd / c.turns) * 1000).toFixed(4)) : 0,
          totalBnaOverheadUsd: Number((billableUsd - primaryCogsUsd).toFixed(6)),
          billableUsd,
          grossMarginUsd: microUsdToUsd(c.billableMicroUsd - c.cogsMicroUsd),
        };
      })
      .sort((a, b) => b.billableMicroUsd - a.billableMicroUsd);

    const topTriggers: TriggerTelemetryStat[] = Array.from(triggerCounts.entries())
      .map(([triggerId, count]) => ({ triggerId, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 25);

    const totalPrimaryCogsUsd = microUsdToUsd(totalPrimaryCogs);
    const totalSafetyOverheadUsd = microUsdToUsd(totalSafetyOverhead);
    const totalBillableUsd = microUsdToUsd(totalBillable);

    return {
      totals: {
        turns: totalTurns,
        totalTokens,
        cacheReadInputTokens,
        cacheWriteInputTokens,
        cogsMicroUsd: totalCogs,
        primaryCogsMicroUsd: totalPrimaryCogs,
        safetyOverheadMicroUsd: totalSafetyOverhead,
        billableMicroUsd: totalBillable,
        cogsUsd: microUsdToUsd(totalCogs),
        primaryCogsUsd: totalPrimaryCogsUsd,
        safetyOverheadUsd: totalSafetyOverheadUsd,
        safetyOverheadPct:
          totalPrimaryCogs > 0
            ? Number(((totalSafetyOverhead / totalPrimaryCogs) * 100).toFixed(1))
            : 0,
        safetyOverheadPer1kTurnsUsd:
          totalTurns > 0 ? Number(((totalSafetyOverheadUsd / totalTurns) * 1000).toFixed(4)) : 0,
        totalBnaOverheadUsd: Number((totalBillableUsd - totalPrimaryCogsUsd).toFixed(6)),
        billableUsd: totalBillableUsd,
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
      "base_agent_cogs_usd",
      "bna_safety_overhead_usd",
      "cogs_usd",
      "billable_usd",
      "stripe_reported",
    ];
    const rows = this.filter(opts).map((r) => {
      const pCogs =
        r.primaryCogsMicroUsd ??
        (r.primaryModel
          ? calculateStageCogsMicroUsd({
              model: r.primaryModel,
              inputTokens: r.primaryInputTokens,
              outputTokens: r.primaryOutputTokens,
            })
          : 0);
      const sOverhead = r.safetyOverheadMicroUsd ?? Math.max(0, r.cogsMicroUsd - pCogs);
      return [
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
        microUsdToUsd(pCogs).toFixed(6),
        microUsdToUsd(sOverhead).toFixed(6),
        microUsdToUsd(r.cogsMicroUsd).toFixed(6),
        microUsdToUsd(r.billableMicroUsd).toFixed(6),
        r.stripeReported,
      ]
        .map(csvCell)
        .join(",");
    });
    return [headers.join(","), ...rows].join("\n");
  }
}

/**
 * Append-only JSONL usage ledger (or pure in-memory when filePath is omitted).
 * Uses O(1) running spend counters and a bounded in-memory recent window.
 * For Fargate / containerized production deployments, prefer DynamoUsageStore
 * (set BNA_USAGE_DYNAMO_TABLE) so usage and budget caps survive deploys/restarts.
 */
export class JsonlUsageStore extends BoundedUsageLedgerBase {
  readonly backendName: string;

  constructor(
    private readonly filePath?: string,
    opts?: { maxInMemoryRecords?: number },
  ) {
    super(opts?.maxInMemoryRecords ?? DEFAULT_MAX_IN_MEMORY_RECORDS);
    this.backendName = filePath ? "jsonl" : "memory";
    if (filePath && existsSync(filePath)) {
      const seenIds = new Set<string>();
      const lines = readFileSync(filePath, "utf8").split("\n").filter((l) => l.trim().length > 0);
      const nowMs = Date.now();
      for (const line of lines) {
        try {
          const parsed = UsageRecord.parse(JSON.parse(line));
          if (seenIds.has(parsed.id)) {
            const existing = this.byId.get(parsed.id);
            if (existing) {
              existing.stripeReported = existing.stripeReported || parsed.stripeReported;
            }
            continue;
          }
          seenIds.add(parsed.id);
          this.ingestRecordInMemory(parsed, nowMs);
        } catch {
          // Skip corrupted partial line on crash recovery
        }
      }
    }
  }

  record(entry: UsageRecord): void {
    const copy = this.ingestRecordInMemory(entry);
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
