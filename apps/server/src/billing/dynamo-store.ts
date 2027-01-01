import {
  DynamoDBClient,
  PutItemCommand,
  ScanCommand,
  UpdateItemCommand,
  type AttributeValue,
} from "@aws-sdk/client-dynamodb";
import { UsageRecord } from "@bna/shared";
import { BoundedUsageLedgerBase, DEFAULT_MAX_IN_MEMORY_RECORDS } from "./store.js";

const DAY_MS = 86_400_000;
const RETENTION_DAYS = 90;

export interface DynamoClientLike {
  send(command: unknown): Promise<unknown>;
}

export interface DynamoUsageStoreOptions {
  tableName: string;
  region?: string;
  client?: DynamoClientLike;
  maxInMemoryRecords?: number;
  hydrateWindowDays?: number;
}

function makeSortKey(entry: UsageRecord): string {
  return `${String(entry.ts).padStart(15, "0")}#${entry.id}`;
}

/**
 * Durable AWS DynamoDB-backed usage ledger (solves Issue #2):
 * - Survives Fargate deploys, restarts, and task replacements ($0 idle on PAY_PER_REQUEST)
 * - Hydrates rolling 30-day per-client O(1) budget counters + bounded recent window on startup
 * - Never stores raw chat text or user IDs (sanitized UsageRecord telemetry only)
 */
export class DynamoUsageStore extends BoundedUsageLedgerBase {
  readonly backendName = "dynamodb";
  private readonly tableName: string;
  private readonly client: DynamoClientLike;
  private readonly hydrateWindowDays: number;
  private readonly pendingWrites = new Set<Promise<void>>();
  private initialized = false;

  constructor(opts: DynamoUsageStoreOptions) {
    super(opts.maxInMemoryRecords ?? DEFAULT_MAX_IN_MEMORY_RECORDS);
    this.tableName = opts.tableName;
    this.hydrateWindowDays = opts.hydrateWindowDays ?? 30;
    this.client = opts.client ?? new DynamoDBClient({ region: opts.region || "us-east-1" });
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    const nowMs = Date.now();
    const cutoffTs = nowMs - this.hydrateWindowDays * DAY_MS;

    const loaded: UsageRecord[] = [];
    let exclusiveStartKey: Record<string, AttributeValue> | undefined;

    do {
      const resp = (await this.client.send(
        new ScanCommand({
          TableName: this.tableName,
          FilterExpression: "#ts >= :cutoff",
          ExpressionAttributeNames: { "#ts": "ts" },
          ExpressionAttributeValues: { ":cutoff": { N: String(cutoffTs) } },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      )) as {
        Items?: Array<Record<string, AttributeValue>>;
        LastEvaluatedKey?: Record<string, AttributeValue>;
      };

      for (const item of resp.Items ?? []) {
        const raw = item.recordJson?.S;
        if (!raw) continue;
        try {
          const parsed = UsageRecord.parse(JSON.parse(raw));
          if (item.stripeReported?.BOOL) {
            parsed.stripeReported = true;
          }
          loaded.push(parsed);
        } catch {
          // Skip malformed row without blocking startup
        }
      }
      exclusiveStartKey = resp.LastEvaluatedKey;
    } while (exclusiveStartKey);

    // Sort chronologically so bounded recent-window eviction keeps the newest records
    loaded.sort((a, b) => a.ts - b.ts);
    for (const rec of loaded) {
      this.ingestRecordInMemory(rec, nowMs);
    }
  }

  private trackWrite(promise: Promise<unknown>): void {
    const tracked = promise
      .then(() => undefined)
      .catch((err) => {
        console.error(
          `[usage-dynamo] write failed (${err instanceof Error ? err.message : String(err)})`,
        );
      })
      .finally(() => {
        this.pendingWrites.delete(tracked);
      });
    this.pendingWrites.add(tracked);
  }

  record(entry: UsageRecord): void {
    const copy = this.ingestRecordInMemory(entry);
    const expiresAt = Math.floor(copy.ts / 1000) + RETENTION_DAYS * 86_400;
    this.trackWrite(
      this.client.send(
        new PutItemCommand({
          TableName: this.tableName,
          Item: {
            pk: { S: copy.clientId },
            sk: { S: makeSortKey(copy) },
            id: { S: copy.id },
            ts: { N: String(copy.ts) },
            stripeReported: { BOOL: Boolean(copy.stripeReported) },
            recordJson: { S: JSON.stringify(copy) },
            expiresAt: { N: String(expiresAt) },
          },
        }),
      ),
    );
  }

  markStripeReported(id: string): void {
    const entry = this.byId.get(id);
    if (!entry || entry.stripeReported) return;
    entry.stripeReported = true;
    this.trackWrite(
      this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: {
            pk: { S: entry.clientId },
            sk: { S: makeSortKey(entry) },
          },
          UpdateExpression: "SET stripeReported = :sr, recordJson = :rj",
          ExpressionAttributeValues: {
            ":sr": { BOOL: true },
            ":rj": { S: JSON.stringify(entry) },
          },
        }),
      ),
    );
  }

  async flush(): Promise<void> {
    if (this.pendingWrites.size === 0) return;
    await Promise.allSettled(Array.from(this.pendingWrites));
  }
}
