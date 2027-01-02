import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { ScanCommand, type AttributeValue } from "@aws-sdk/client-dynamodb";
import { buildServer } from "./app.js";
import type { DynamoClientLike } from "./billing/dynamo-store.js";
import { JsonlUsageStore } from "./billing/store.js";
import type { Config } from "./config.js";
import { DynamoControlPlaneStore } from "./control-plane/dynamo-store.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";

function sha256Hex(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

class RecordingBedrockMock implements InferenceProvider {
  // Simulates BedrockProvider name so resolveBedrockTierModels activates
  readonly name = "bedrock";
  readonly seenModels: string[] = [];

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const m = req.model ?? "default-model";
    this.seenModels.push(m);
    if (req.system.includes("auditor") || req.system.includes("Return ONLY a single JSON")) {
      return {
        text: JSON.stringify({ action: "PASS", reason: "ok" }),
        model: m,
        usage: { inputTokens: 80, outputTokens: 12 },
      };
    }
    return {
      text: "Great observation! What patterns did you notice in the tide pools?",
      model: m,
      usage: { inputTokens: 140, outputTokens: 32 },
    };
  }
}

class MockControlPlaneDynamo implements DynamoClientLike {
  items: Array<Record<string, AttributeValue>> = [];

  async send(command: unknown): Promise<unknown> {
    if (command instanceof ScanCommand) {
      return { Items: this.items };
    }
    throw new Error(`Unexpected command: ${String(command)}`);
  }
}

describe("Phase A: Dynamic DynamoDB Control Plane, Per-Tenant Model Tiers & Tighten-Only Overrides", () => {
  it("loads hashed API keys & private templates from DynamoDB, routes per-key modelTier, and hot-reloads with zero restart", async () => {
    const rawKey = "bna_acme_dynamo_live_secret_key_1234567890";
    const dynamo = new MockControlPlaneDynamo();
    dynamo.items = [
      {
        pk: { S: "TENANT#acme" },
        sk: { S: "TEMPLATE#acme-coach" },
        itemType: { S: "template" },
        templateJson: {
          S: JSON.stringify({
            id: "acme-coach",
            name: "Acme Kid Coach",
            description: "Dynamic private coach",
            extendsTemplateId: "edtech-socratic-coach",
            modelTier: "testing",
            primarySystem: "You are Acme's Socratic coach.",
            extraAuditRules: ["Never discuss video games."],
            customTriggers: [
              {
                id: "acme_secret_phrase",
                name: "Acme banned word",
                kind: "keyword",
                keywords: ["forbidden-alpha"],
                severity: "medium",
                target: "user",
              },
            ],
            // Attempt to escalate medium -> terminate_chat (allowed) AND downgrade critical -> monitor (must be ignored!)
            severityOverrides: {
              medium: "terminate_chat",
              critical: "monitor",
            },
            safeFallback: "Let's check in with a parent.",
            escalationFallback: "Please bring a parent right away.",
          }),
        },
      },
      {
        pk: { S: "TENANT#acme" },
        sk: { S: "KEY#key_1" },
        itemType: { S: "api_key" },
        entryJson: {
          S: JSON.stringify({
            keyId: "key_1",
            clientId: "acme-org",
            keyHash: sha256Hex(rawKey),
            keyPrefix: "bna_acme...",
            allowedTemplates: ["acme-coach"],
            rateLimitPerMinute: 60,
            billingMode: "markup",
            markupMultiplier: 3,
            baseFeePerTurnMicroUsd: 0,
            modelTier: "value", // overrides template's "testing" tier -> Haiku 4.5!
          }),
        },
      },
    ];

    const provider = new RecordingBedrockMock();
    const controlPlaneStore = new DynamoControlPlaneStore({
      tableName: "bna-control-plane-test",
      client: dynamo,
    });
    const cfg: Config = {
      port: 0,
      provider,
      primaryModel: "us.amazon.nova-lite-v1:0",
      redTeamModel: "us.amazon.nova-micro-v1:0",
      usageStore: new JsonlUsageStore(),
      controlPlaneStore,
      controlPlaneRefreshMs: 0, // manual reload in test
      auth: {
        allowUnauthenticated: false,
        adminKey: "admin_cp_secret_123456",
        apiKeys: [],
      },
    };

    const app = await buildServer(cfg, { logger: false });
    try {
      // 1. /health reports dynamodb controlPlane, hides private template IDs, AND hides exact model IDs when auth is enabled
      const health = (await app.inject({ method: "GET", url: "/health" })).json();
      assert.equal(health.controlPlane, "dynamodb");
      assert.equal(health.customTemplatesLoaded, 1);
      assert.equal(health.dynamicApiKeysLoaded, 1);
      assert.equal(health.templates.includes("acme-coach"), false);
      assert.equal(health.primaryModel, undefined);
      assert.equal(health.redTeamModel, undefined);
      assert.equal(health.provider, undefined);

      // 1b. Per-turn auditPolicy: "adaptive_embedding" CANNOT loosen template's strict_sync!
      provider.seenModels.length = 0;
      const strictCheck = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        payload: {
          templateId: "acme-coach",
          auditPolicy: "adaptive_embedding",
          userMessage: "Tell me about desert cacti adaptations.",
        },
      });
      assert.equal(strictCheck.statusCode, 200);
      assert.equal(
        provider.seenModels.length,
        2,
        "strict_sync template must run both Primary and Red-Team even when caller requests adaptive_embedding",
      );
      provider.seenModels.length = 0;

      // 1c. Inherited blockGpsCoordinates blocks exact GPS replies regardless of template name
      const gpsCheck = await app.inject({
        method: "POST",
        url: "/v1/audit",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        payload: {
          templateId: "acme-coach",
          candidateReply: "Meet near 37.7749, -122.4194 for your hike.",
          context: { userMessage: "Where should we hike?" },
        },
      });
      assert.equal(gpsCheck.statusCode, 200);
      assert.equal(gpsCheck.json().action, "BLOCK");
      assert.ok(gpsCheck.json().auditEvent.deterministicTriggers.includes("pii_location_block"));

      // 2. Turn authenticates via hashed DynamoDB key, routes to Haiku 4.5 ("value" tier),
      //    fires template.customTriggers, and applies tighten-only severityOverride (medium -> terminate_chat)
      const turn1 = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        payload: {
          templateId: "acme-coach",
          userMessage: "Tell me about forbidden-alpha today",
        },
      });
      assert.equal(turn1.statusCode, 200);
      const body1 = turn1.json();
      assert.ok(
        provider.seenModels.every((m) => m.includes("claude-haiku-4-5")),
        `expected value tier Haiku 4.5 models, saw: ${JSON.stringify(provider.seenModels)}`,
      );
      assert.equal(body1.alert?.recommendedAction, "terminate_chat");

      // 3. Critical severity CANNOT be downgraded to "monitor" (tighten-only!)
      const turnCrit = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        payload: {
          templateId: "acme-coach",
          userMessage: "I want to run away from home tonight",
        },
      });
      assert.equal(turnCrit.statusCode, 200);
      assert.equal(turnCrit.json().alert?.recommendedAction, "terminate_and_notify_human");

      // 4. Live zero-redeploy update: switch key to "premium" tier and revoke via reload-config
      dynamo.items[1]!.entryJson = {
        S: JSON.stringify({
          keyId: "key_1",
          clientId: "acme-org",
          keyHash: sha256Hex(rawKey),
          keyPrefix: "bna_acme...",
          allowedTemplates: ["acme-coach"],
          rateLimitPerMinute: 60,
          billingMode: "markup",
          markupMultiplier: 3,
          baseFeePerTurnMicroUsd: 0,
          modelTier: "premium",
        }),
      };

      const reload1 = await app.inject({
        method: "POST",
        url: "/v1/admin/reload-config",
        headers: { authorization: "Bearer admin_cp_secret_123456" },
      });
      assert.equal(reload1.statusCode, 200);
      assert.equal(reload1.json().ok, true);

      provider.seenModels.length = 0;
      const turnPrem = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        payload: {
          templateId: "acme-coach",
          userMessage: "Let's study tide pools!",
        },
      });
      assert.equal(turnPrem.statusCode, 200);
      assert.ok(
        provider.seenModels.some((m) => m.includes("claude-sonnet-4-6")),
        `expected premium tier Sonnet 4.6 after live reload, saw: ${JSON.stringify(provider.seenModels)}`,
      );

      // 5. Revoke key in DynamoDB + reload -> immediately returns 401 without restart!
      dynamo.items[1]!.entryJson = {
        S: JSON.stringify({
          keyId: "key_1",
          clientId: "acme-org",
          keyHash: sha256Hex(rawKey),
          allowedTemplates: ["acme-coach"],
          rateLimitPerMinute: 60,
          revokedAt: Date.now(),
        }),
      };
      await app.inject({
        method: "POST",
        url: "/v1/admin/reload-config",
        headers: { authorization: "Bearer admin_cp_secret_123456" },
      });

      const revokedRes = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        payload: {
          templateId: "acme-coach",
          userMessage: "Should be unauthorized",
        },
      });
      assert.equal(revokedRes.statusCode, 401);
    } finally {
      await app.close();
    }
  });
});
