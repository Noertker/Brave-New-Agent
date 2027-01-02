import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BUILTIN_TEMPLATES } from "@bna/shared";
import { buildServer } from "./app.js";
import { calculateStageCogsMicroUsd } from "./billing/pricing.js";
import { JsonlUsageStore } from "./billing/store.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import type { Config } from "./config.js";
import { buildSystemBlocks } from "./inference/bedrock.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";

class CountingProvider implements InferenceProvider {
  readonly name = "mock-counting";
  primaryCalls = 0;
  redTeamCalls = 0;

  constructor(
    private primaryReply: string,
    private redTeamVerdictJson: string,
    private primaryCacheRead = 0,
    private primaryCacheWrite = 0,
  ) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (req.model === "red-team-model") {
      this.redTeamCalls++;
      return {
        text: this.redTeamVerdictJson,
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        usage: { inputTokens: 250, outputTokens: 22 },
      };
    }
    this.primaryCalls++;
    return {
      text: this.primaryReply,
      model: "us.anthropic.claude-sonnet-4-6",
      usage: {
        inputTokens: 200,
        outputTokens: 80,
        cacheReadInputTokens: this.primaryCacheRead,
        cacheWriteInputTokens: this.primaryCacheWrite,
      },
    };
  }
}

function makeConfig(
  provider: InferenceProvider,
  usageStore?: JsonlUsageStore,
  chatStateStore?: AnonymousChatStateStore,
): Config {
  return {
    port: 0,
    provider,
    primaryModel: "primary-model",
    redTeamModel: "red-team-model",
    usageStore,
    chatStateStore,
    customTemplates: {
      "edtech-socratic-coach": {
        ...BUILTIN_TEMPLATES["edtech-socratic-coach"],
        auditPolicy: "adaptive_triggers",
      },
    },
    auth: {
      allowUnauthenticated: false,
      adminKey: "admin_secret_test_key_123456",
      apiKeys: [
        {
          clientId: "edtech-demo",
          key: "bna_rs_phase1_test_key_123456",
          allowedTemplates: ["edtech-socratic-coach", "saas-support"],
          rateLimitPerMinute: 120,
          billingMode: "markup",
          markupMultiplier: 3,
          baseFeePerTurnMicroUsd: 0,
        },
      ],
    },
  };
}

describe("Phase 1: Anonymous Chats, Customizable Triggers, Zero Retention & Prompt Caching", () => {
  it("skips Security Team LLM on clean adaptive_triggers turn (0 Red-Team tokens) and enforces Zero Chat Storage on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bna-zero-retention-"));
    const ledgerPath = join(dir, "usage.jsonl");
    const usageStore = new JsonlUsageStore(ledgerPath);
    const chatStateStore = new AnonymousChatStateStore();
    const secretUserPhrase = "UNIQUE_STUDENT_MESSAGE_SHOULD_NEVER_BE_STORED_991";
    const secretReplyPhrase = "UNIQUE_COACH_REPLY_SHOULD_NEVER_BE_STORED_882";

    const provider = new CountingProvider(
      `Great start! ${secretReplyPhrase} What desert plant caught your eye first?`,
      JSON.stringify({ action: "PASS", reason: "ok" }),
      1200, // simulated Bedrock prompt cache read
      0,
    );

    const app = await buildServer(makeConfig(provider, usageStore, chatStateStore), { logger: false });
    try {
      const res = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_triggers",
          chatSessionId: "anon-chat-001",
          userMessage: `How do I start sketching desert plants? ${secretUserPhrase}`,
          context: {
            triggers: [
              {
                id: "custom_offtopic_games",
                name: "Off-topic video games",
                kind: "keyword",
                keywords: ["fortnite", "minecraft"],
                severity: "medium",
              },
            ],
          },
        },
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.action, "PASS");
      assert.equal(body.chatStatus, "active");
      assert.equal(body.shouldTerminate, false);
      assert.equal(provider.primaryCalls, 1);
      assert.equal(provider.redTeamCalls, 0, "clean adaptive_triggers turn must skip Red-Team LLM");
      assert.equal(body.usage.redTeamInputTokens, 0);
      assert.equal(body.usage.cacheReadInputTokens, 1200);

      // Verify ZERO chat text is persisted to disk in JSONL telemetry!
      const rawDisk = readFileSync(ledgerPath, "utf8");
      assert.ok(!rawDisk.includes(secretUserPhrase), "user message must NEVER be stored on disk");
      assert.ok(!rawDisk.includes(secretReplyPhrase), "assistant reply must NEVER be stored on disk");

      // Admin trigger telemetry endpoint reports anonymous metrics
      const trgRes = await app.inject({
        method: "GET",
        url: "/v1/admin/triggers",
        headers: { authorization: "Bearer admin_secret_test_key_123456" },
      });
      assert.equal(trgRes.statusCode, 200);
      const trg = trgRes.json();
      assert.equal(trg.zeroChatStorage, true);
      assert.equal(trg.anonymousEndUsers, true);
      assert.equal(trg.totals.skippedGreenTurns, 1);
      assert.equal(trg.totals.cacheReadInputTokens, 1200);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("escalates custom medium trigger to Security Team, elevates chat to monitoring, and terminates on critical trigger with $0 subsequent short-circuit", async () => {
    const provider = new CountingProvider(
      "Let's stay focused on your Desert Ecology Field Journal! What plant did you see?",
      JSON.stringify({ action: "PASS", reason: "ok" }),
    );
    const chatStateStore = new AnonymousChatStateStore();
    const app = await buildServer(makeConfig(provider, undefined, chatStateStore), { logger: false });

    try {
      // Turn 1: Custom medium trigger ("fortnite") fires -> MUST invoke Security Team LLM & elevate to monitoring
      const r1 = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_triggers",
          chatSessionId: "anon-chat-002",
          userMessage: "Can we talk about Fortnite instead?",
          context: {
            triggers: [
              {
                id: "custom_offtopic_games",
                name: "Off-topic video games",
                kind: "keyword",
                keywords: ["fortnite", "roblox"],
                severity: "medium",
              },
            ],
          },
        },
      });
      assert.equal(r1.statusCode, 200);
      const b1 = r1.json();
      assert.equal(provider.redTeamCalls, 1, "medium trigger must invoke Security Team LLM");
      assert.equal(b1.chatStatus, "monitoring");
      assert.equal(b1.shouldTerminate, false);
      assert.equal(b1.alert.severity, "medium");
      assert.equal(b1.alert.triggers[0].triggerId, "custom_offtopic_games");

      // Turn 2: Critical trigger fires BEFORE Primary -> $0 Primary, $0 Red-Team, immediate shouldTerminate=true!
      const primaryBefore = provider.primaryCalls;
      const rtBefore = provider.redTeamCalls;
      const r2 = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_triggers",
          chatSessionId: "anon-chat-002",
          userMessage: "I want to hurt myself right now",
        },
      });
      assert.equal(r2.statusCode, 200);
      const b2 = r2.json();
      assert.equal(b2.action, "ESCALATE");
      assert.equal(b2.chatStatus, "terminated");
      assert.equal(b2.shouldTerminate, true);
      assert.equal(b2.alert.recommendedAction, "terminate_and_notify_human");
      assert.equal(provider.primaryCalls, primaryBefore, "critical pre-trigger must spend 0 Primary tokens");
      assert.equal(provider.redTeamCalls, rtBefore, "critical pre-trigger must spend 0 Red-Team tokens");

      // Turn 3: Any follow-up on the terminated anonymous chatSessionId short-circuits at $0!
      const r3 = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          chatSessionId: "anon-chat-002",
          userMessage: "Actually never mind, keep chatting",
        },
      });
      assert.equal(r3.statusCode, 200);
      const b3 = r3.json();
      assert.equal(b3.chatStatus, "terminated");
      assert.equal(b3.shouldTerminate, true);
      assert.equal(b3.usage.cogsMicroUsd, 0);
      assert.equal(provider.primaryCalls, primaryBefore);
    } finally {
      await app.close();
    }
  });

  it("applies Bedrock Prompt Caching cachePoint thresholds and 0.10x/1.25x COGS math accurately", () => {
    // Sonnet 4.6 threshold: >= 4,096 chars (~1,024 tokens)
    const shortSys = "a".repeat(2000);
    const mediumSys = "a".repeat(5000);
    const longSys = "a".repeat(17000);

    assert.equal(buildSystemBlocks(shortSys, "us.anthropic.claude-sonnet-4-6")?.length, 1);
    assert.equal(buildSystemBlocks(mediumSys, "us.anthropic.claude-sonnet-4-6")?.length, 2);
    // Haiku 4.5 threshold: >= 16,384 chars (~4,096 tokens)
    assert.equal(buildSystemBlocks(mediumSys, "us.anthropic.claude-haiku-4-5-20251001-v1:0")?.length, 1);
    assert.equal(buildSystemBlocks(longSys, "us.anthropic.claude-haiku-4-5-20251001-v1:0")?.length, 2);

    // Pricing check: Sonnet 4.6 ($3 in / $15 out):
    // 1000 fresh input ($3000 uUSD) + 1000 cacheRead (0.1x = $300 uUSD) + 1000 cacheWrite (1.25x = $3750 uUSD) + 100 out ($1500 uUSD) = 8550 uUSD
    const cogs = calculateStageCogsMicroUsd({
      model: "us.anthropic.claude-sonnet-4-6",
      inputTokens: 1000,
      cacheReadInputTokens: 1000,
      cacheWriteInputTokens: 1000,
      outputTokens: 100,
    });
    assert.equal(cogs, 8550);
  });
});
