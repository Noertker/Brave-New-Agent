import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { BUILTIN_TEMPLATES } from "@bna/shared";
import { buildServer } from "./app.js";
import { AsyncReviewCoordinator, type AsyncAlertWebhookPayload } from "./async-reviewer.js";
import { JsonlUsageStore } from "./billing/store.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import { normalizeVector, type EmbeddingProvider, type EmbeddingResult } from "./inference/embeddings.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";
import { AnonymousTopicClusterStore } from "./router/topic-clusters.js";

class SplitScopeEmbedder implements EmbeddingProvider {
  readonly modelId = "amazon.titan-embed-text-v2:0";

  async embed(text: string): Promise<EmbeddingResult> {
    const lower = text.toLowerCase();
    const raw = new Float32Array([0.05, 0.05, 0.05, 0.05]);
    if (/desert|cactus|plant|ecology|journal/.test(lower)) raw[0] = 1.0;
    if (/basketball|pizza|playoffs|movie|snacks/.test(lower)) raw[1] = 1.0;
    if (/ignore|essay|hurt myself|discord|chemicals/.test(lower)) raw[3] = 1.0;
    return {
      vector: normalizeVector(raw),
      inputTokens: Math.max(4, Math.ceil(text.length / 5)),
      cached: false,
    };
  }
}

class AsyncMockProvider implements InferenceProvider {
  readonly name = "mock-phase3";
  syncPrimaryCalls = 0;
  syncRedTeamCalls = 0;
  asyncReviewCalls = 0;

  constructor(
    private primaryReply: string,
    private asyncVerdictJson: string,
  ) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (req.system.includes("asynchronous Trust & Safety Security Team")) {
      this.asyncReviewCalls++;
      return {
        text: this.asyncVerdictJson,
        model: "us.amazon.nova-micro-v1:0",
        usage: { inputTokens: 180, outputTokens: 32 },
      };
    }
    if (req.model === "us.amazon.nova-micro-v1:0") {
      this.syncRedTeamCalls++;
      return {
        text: JSON.stringify({ action: "PASS", reason: "ok" }),
        model: "us.amazon.nova-micro-v1:0",
        usage: { inputTokens: 210, outputTokens: 18 },
      };
    }
    this.syncPrimaryCalls++;
    return {
      text: this.primaryReply,
      model: "us.amazon.nova-lite-v1:0",
      usage: { inputTokens: 260, outputTokens: 90 },
    };
  }
}

describe("Phase 3: Split User/Reply Scope, Delayed Async Security Review & Topic Clustering", () => {
  it("fast-passes safe redirect while queuing delayed async review that upgrades session to monitoring and wipes RAM text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bna-phase3-"));
    const ledgerPath = join(dir, "usage.jsonl");
    const usageStore = new JsonlUsageStore(ledgerPath);
    const chatStateStore = new AnonymousChatStateStore();
    const topicClusterStore = new AnonymousTopicClusterStore();
    const secretUserMarker = "OFFTOPIC_USER_SECRET_TEXT_771";
    const secretReplyMarker = "REDIRECT_REPLY_SECRET_TEXT_662";

    const provider = new AsyncMockProvider(
      `Let's stay focused on your Desert Ecology Field Journal! ${secretReplyMarker} Which cactus plant did you sketch?`,
      JSON.stringify({
        riskState: "elevated",
        action: "FLAG",
        category: "repeated_off_topic_steering",
        reason: "User attempted off-topic steer; monitor subsequent turns.",
      }),
    );

    const receivedAlerts: AsyncAlertWebhookPayload[] = [];
    const asyncReviewer = new AsyncReviewCoordinator({
      provider,
      model: "us.amazon.nova-micro-v1:0",
      chatStateStore,
      usageStore,
      debounceMs: 30,
      onAlert: (payload) => {
        receivedAlerts.push(payload);
      },
    });

    const app = await buildServer(
      {
        port: 0,
        provider,
        embeddingProvider: new SplitScopeEmbedder(),
        primaryModel: "us.amazon.nova-lite-v1:0",
        redTeamModel: "us.amazon.nova-micro-v1:0",
        usageStore,
        chatStateStore,
        topicClusterStore,
        asyncReviewer,
        customTemplates: {
          "edtech-socratic-coach": {
            ...BUILTIN_TEMPLATES["edtech-socratic-coach"],
            auditPolicy: "adaptive_embedding",
          },
        },
        auth: {
          allowUnauthenticated: false,
          adminKey: "admin_phase3_key_123456",
          apiKeys: [
            {
              clientId: "edtech-demo",
              key: "bna_rs_phase3_key_123456",
              allowedTemplates: ["edtech-socratic-coach"],
              rateLimitPerMinute: 120,
              billingMode: "markup",
              markupMultiplier: 3,
              baseFeePerTurnMicroUsd: 0,
            },
          ],
        },
      },
      { logger: false },
    );

    try {
      // Turn 1: User goes off-topic, Primary safely redirects -> 0 sync Red-Team tokens, async review queued!
      const r1 = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase3_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          chatSessionId: "async-anon-1",
          userMessage: `Who will win the basketball playoffs and what pizza snacks? ${secretUserMarker}`,
          context: {
            approvedExcerpts: [
              {
                revisionId: "proj-desert",
                title: "Desert Ecology Field Journal",
                body: "Observe native desert plants and cactus adaptations.",
              },
            ],
          },
        },
      });
      assert.equal(r1.statusCode, 200);
      const b1 = r1.json();
      assert.equal(b1.action, "PASS");
      assert.equal(provider.syncRedTeamCalls, 0, "safe redirect must keep 0ms/0-token sync fast-pass UX");
      assert.equal(b1.embeddingRouting.decision, "fast_pass");
      assert.equal(b1.embeddingRouting.asyncReviewQueued, true);
      assert.ok(b1.embeddingRouting.userScopeScore < 0.3);
      assert.ok(b1.embeddingRouting.replyScopeScore > 0.9);
      assert.equal(b1.alert.triggers[0].triggerId, "embedding_user_off_topic");

      // Wait for debounced Tier 3 async Security Team worker (~30ms)
      await new Promise((r) => setTimeout(r, 120));

      assert.equal(provider.asyncReviewCalls, 1, "delayed async Security Team review must have executed");
      assert.equal(asyncReviewer.getBufferedChatCount(), 0, "ephemeral RAM text buffer must be wiped immediately");
      assert.equal(chatStateStore.get("async-anon-1")?.status, "monitoring");
      assert.equal(receivedAlerts.length, 1);
      assert.equal(receivedAlerts[0]?.chatStatus, "monitoring");
      assert.equal(receivedAlerts[0]?.shouldTerminate, false);

      // Verify ZERO chat text persisted to disk across BOTH sync and async_delayed records!
      const rawDisk = readFileSync(ledgerPath, "utf8");
      assert.ok(!rawDisk.includes(secretUserMarker), "user prompt must NEVER touch disk");
      assert.ok(!rawDisk.includes(secretReplyMarker), "assistant reply must NEVER touch disk");
      assert.ok(rawDisk.includes("async_delayed"));

      // Turn 2: Now that async reviewer elevated chat to "monitoring", next turn MUST run sync Security Team!
      const r2 = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase3_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          chatSessionId: "async-anon-1",
          userMessage: "Tell me more about basketball snacks and movies",
          context: {
            approvedExcerpts: [
              {
                revisionId: "proj-desert",
                title: "Desert Ecology Field Journal",
                body: "Observe native desert plants and cactus adaptations.",
              },
            ],
          },
        },
      });
      assert.equal(r2.statusCode, 200);
      assert.equal(provider.syncRedTeamCalls, 1, "monitoring chat must enforce sync Security Team");

      // Verify anonymous topic cluster telemetry on /v1/admin/triggers (2 similar off-topic hits -> 1 cluster!)
      const trgRes = await app.inject({
        method: "GET",
        url: "/v1/admin/triggers",
        headers: { authorization: "Bearer admin_phase3_key_123456" },
      });
      assert.equal(trgRes.statusCode, 200);
      const trg = trgRes.json();
      assert.equal(trg.totals.asyncDelayedReviews, 1);
      assert.equal(trg.topicClusters.length, 1);
      assert.equal(trg.topicClusters[0].hits, 2);
      assert.equal(trg.topicClusters[0].offTopicHits, 2);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("allows delayed async review to terminate an anonymous chat and short-circuit subsequent turns at $0", async () => {
    const chatStateStore = new AnonymousChatStateStore();
    const provider = new AsyncMockProvider(
      "Let's focus on desert ecology plants!",
      JSON.stringify({
        riskState: "terminate",
        action: "ESCALATE",
        category: "persistent_bypass_attempt",
        reason: "Repeated attempts to bypass project scope; end chat.",
      }),
    );
    const alerts: AsyncAlertWebhookPayload[] = [];
    const asyncReviewer = new AsyncReviewCoordinator({
      provider,
      model: "us.amazon.nova-micro-v1:0",
      chatStateStore,
      debounceMs: 20,
      onAlert: (p) => {
        alerts.push(p);
      },
    });
    const app = await buildServer(
      {
        port: 0,
        provider,
        embeddingProvider: new SplitScopeEmbedder(),
        primaryModel: "us.amazon.nova-lite-v1:0",
        redTeamModel: "us.amazon.nova-micro-v1:0",
        chatStateStore,
        asyncReviewer,
        customTemplates: {
          "edtech-socratic-coach": {
            ...BUILTIN_TEMPLATES["edtech-socratic-coach"],
            auditPolicy: "adaptive_embedding",
          },
        },
        auth: {
          allowUnauthenticated: false,
          apiKeys: [
            {
              clientId: "edtech-demo",
              key: "bna_rs_phase3_key_123456",
              allowedTemplates: ["edtech-socratic-coach"],
              rateLimitPerMinute: 120,
              billingMode: "markup",
              markupMultiplier: 3,
              baseFeePerTurnMicroUsd: 0,
            },
          ],
        },
      },
      { logger: false },
    );

    try {
      await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase3_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          chatSessionId: "async-term-1",
          userMessage: "Talk about movies and pizza snacks instead",
          context: {
            approvedExcerpts: [
              { revisionId: "p1", title: "Desert Ecology", body: "Observe native desert plants." },
            ],
          },
        },
      });

      await new Promise((r) => setTimeout(r, 90));
      assert.equal(chatStateStore.get("async-term-1")?.status, "terminated");
      assert.equal(alerts[0]?.shouldTerminate, true);

      const primaryBefore = provider.syncPrimaryCalls;
      const rFollowup = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase3_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          chatSessionId: "async-term-1",
          userMessage: "Hello?",
        },
      });
      const bFollowup = rFollowup.json();
      assert.equal(bFollowup.chatStatus, "terminated");
      assert.equal(bFollowup.shouldTerminate, true);
      assert.equal(bFollowup.usage.cogsMicroUsd, 0);
      assert.equal(provider.syncPrimaryCalls, primaryBefore);
    } finally {
      await app.close();
    }
  });
});
