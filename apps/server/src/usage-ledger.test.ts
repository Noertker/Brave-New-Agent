import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { PutItemCommand, ScanCommand, UpdateItemCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";
import type { UsageRecord } from "@bna/shared";
import { buildServer } from "./app.js";
import { DynamoUsageStore, type DynamoClientLike } from "./billing/dynamo-store.js";
import { JsonlUsageStore } from "./billing/store.js";
import type { Config } from "./config.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";

class FastBudgetMockProvider implements InferenceProvider {
  readonly name = "mock-usage-ledger";

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (req.model === "red-team-model") {
      return {
        text: JSON.stringify({ action: "PASS", reason: "ok" }),
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        usage: { inputTokens: 100, outputTokens: 15 },
      };
    }
    return {
      text: "Great observation! What patterns did you notice?",
      model: "us.anthropic.claude-sonnet-4-6",
      usage: { inputTokens: 200, outputTokens: 60 },
    };
  }
}

class InMemoryDynamoMock implements DynamoClientLike {
  readonly items = new Map<string, Record<string, AttributeValue>>();

  async send(command: unknown): Promise<unknown> {
    if (command instanceof PutItemCommand) {
      const item = command.input.Item!;
      const key = `${item.pk?.S}::${item.sk?.S}`;
      this.items.set(key, { ...item });
      return {};
    }
    if (command instanceof UpdateItemCommand) {
      const k = command.input.Key!;
      const key = `${k.pk?.S}::${k.sk?.S}`;
      const existing = this.items.get(key);
      if (existing && command.input.ExpressionAttributeValues) {
        existing.stripeReported = command.input.ExpressionAttributeValues[":sr"]!;
        existing.recordJson = command.input.ExpressionAttributeValues[":rj"]!;
      }
      return {};
    }
    if (command instanceof ScanCommand) {
      const cutoff = Number(command.input.ExpressionAttributeValues?.[":cutoff"]?.N ?? "0");
      const matched = Array.from(this.items.values()).filter((it) => Number(it.ts?.N ?? "0") >= cutoff);
      return { Items: matched };
    }
    throw new Error(`Unexpected DynamoDB command: ${String(command)}`);
  }
}

function makeServerConfig(usageStore: Config["usageStore"]): Config {
  return {
    port: 0,
    provider: new FastBudgetMockProvider(),
    primaryModel: "primary-model",
    redTeamModel: "red-team-model",
    usageStore,
    auth: {
      allowUnauthenticated: false,
      adminKey: "admin_ledger_test_key_123456",
      apiKeys: [
        {
          clientId: "edtech-demo",
          key: "bna_ledger_test_key_123456",
          allowedTemplates: ["edtech-socratic-coach"],
          rateLimitPerMinute: 120,
          billingMode: "markup",
          markupMultiplier: 3,
          baseFeePerTurnMicroUsd: 0,
          dailyBudgetMicroUsd: 5000,
          monthlyBudgetMicroUsd: 5000,
        },
      ],
    },
  };
}

describe("Issue #2: Durable Usage Ledger, O(1) Budget Counters & Bounded RAM", () => {
  it("preserves daily and monthly budget caps across JSONL store reloads (restart persistence)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bna-ledger-"));
    const ledgerPath = join(dir, "usage.jsonl");

    try {
      // Server 1 executes 1 turn (~5,025 billable uUSD > 5,000 cap)
      const app1 = await buildServer(makeServerConfig(new JsonlUsageStore(ledgerPath)), { logger: false });
      try {
        const res1 = await app1.inject({
          method: "POST",
          url: "/v1/turn",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer bna_ledger_test_key_123456",
          },
          payload: {
            templateId: "edtech-socratic-coach",
            userMessage: "Tell me about desert plants",
          },
        });
        assert.equal(res1.statusCode, 200);
      } finally {
        await app1.close();
      }

      // Server 2 simulates a fresh deploy/restart reloading the durable file
      const app2 = await buildServer(makeServerConfig(new JsonlUsageStore(ledgerPath)), { logger: false });
      try {
        const res2 = await app2.inject({
          method: "POST",
          url: "/v1/turn",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer bna_ledger_test_key_123456",
          },
          payload: {
            templateId: "edtech-socratic-coach",
            userMessage: "Another question after restart",
          },
        });
        assert.equal(res2.statusCode, 402);
        assert.equal(res2.json().error, "budget_exceeded");
      } finally {
        await app2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists usage, Stripe reporting flags, and budget caps across DynamoUsageStore restarts with zero chat text", async () => {
    const dynamo = new InMemoryDynamoMock();

    // Server 1 writes a turn & marks it Stripe-reported, then shuts down (flushing pending writes)
    const store1 = new DynamoUsageStore({ tableName: "bna-usage-test", client: dynamo });
    const app1 = await buildServer(makeServerConfig(store1), { logger: false });
    try {
      const health = (await app1.inject({ method: "GET", url: "/health" })).json();
      assert.equal(health.usageStore, "dynamodb");

      const res1 = await app1.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_ledger_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          userMessage: "SECRET_STUDENT_MESSAGE_MUST_NOT_BE_STORED",
        },
      });
      assert.equal(res1.statusCode, 200);
      const recent = store1.listRecent({ limit: 1 });
      assert.equal(recent.length, 1);
      store1.markStripeReported(recent[0]!.id);
    } finally {
      await app1.close();
    }

    // Verify DynamoDB item exists and contains ZERO raw chat text
    assert.equal(dynamo.items.size, 1);
    const storedSerialized = JSON.stringify(Array.from(dynamo.items.values()));
    assert.equal(storedSerialized.includes("SECRET_STUDENT_MESSAGE_MUST_NOT_BE_STORED"), false);

    // Server 2 starts fresh against the same DynamoDB table -> hydrates cap + Stripe flag
    const store2 = new DynamoUsageStore({ tableName: "bna-usage-test", client: dynamo });
    const app2 = await buildServer(makeServerConfig(store2), { logger: false });
    try {
      const summary = store2.summarize();
      assert.equal(summary.totals.turns, 1);
      assert.equal(summary.totals.stripeReportedCount, 1);
      assert.ok(summary.totals.primaryCogsMicroUsd > 0, "tracks baseline Primary agent COGS");
      assert.ok(summary.totals.safetyOverheadMicroUsd > 0, "tracks marginal BNA safety overhead COGS");
      assert.equal(
        summary.totals.primaryCogsMicroUsd + summary.totals.safetyOverheadMicroUsd,
        summary.totals.cogsMicroUsd,
      );
      assert.ok(summary.totals.safetyOverheadPct > 0);

      const dashRes = await app2.inject({ method: "GET", url: "/dashboard" });
      assert.equal(dashRes.statusCode, 200);
      assert.ok(dashRes.body.includes("BNA Safety Overhead"));

      const res2 = await app2.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_ledger_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          userMessage: "Should be blocked by hydrated cap",
        },
      });
      assert.equal(res2.statusCode, 402);
      assert.equal(res2.json().error, "budget_exceeded");
    } finally {
      await app2.close();
    }
  });

  it("keeps in-memory history bounded and O(1) budget checks constant-time even after 20,000 turns", () => {
    const store = new JsonlUsageStore(undefined, { maxInMemoryRecords: 500 });
    const now = Date.now();

    for (let i = 0; i < 20_000; i++) {
      const rec: UsageRecord = {
        id: `u_${i}`,
        ts: now - (i % 3_600_000), // within last hour
        clientId: "high-volume-tenant",
        templateId: "saas-support",
        auditEventId: `evt_${i}`,
        action: "PASS",
        provider: "bedrock",
        primaryInputTokens: 100,
        primaryOutputTokens: 20,
        redTeamInputTokens: 0,
        redTeamOutputTokens: 0,
        cogsMicroUsd: 50,
        billableMicroUsd: 150,
        stripeReported: true,
      };
      store.record(rec);
    }

    // Memory strictly bounded to maxInMemoryRecords (not all 20,000 records)
    assert.equal(store.inMemoryCount(), 500);

    // O(1) spend tracker retains exact total across ALL 20,000 turns (even evicted ones!)
    assert.equal(store.getClientSpendMicroUsd("high-volume-tenant", "daily", now), 20_000 * 150);
    assert.equal(store.getClientSpendMicroUsd("high-volume-tenant", "monthly", now), 20_000 * 150);

    // 1,000 consecutive daily+monthly budget cap checks stay well under 25ms total (<0.025ms each)
    const t0 = performance.now();
    for (let i = 0; i < 1_000; i++) {
      store.getClientSpendMicroUsd("high-volume-tenant", "daily", now);
      store.getClientSpendMicroUsd("high-volume-tenant", "monthly", now);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 25, `1,000 O(1) cap lookups should be <25ms, got ${elapsedMs.toFixed(2)}ms`);
  });
});
