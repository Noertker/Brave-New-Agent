import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BUILTIN_TEMPLATES } from "@bna/shared";
import { buildServer } from "./app.js";
import { calculateStageCogsMicroUsd } from "./billing/pricing.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import { resolveBedrockTierModels, type Config } from "./config.js";
import { normalizeVector, type EmbeddingProvider, type EmbeddingResult } from "./inference/embeddings.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";

/**
 * Deterministic 4-axis semantic mock embedder:
 * axis 0 = desert ecology / plants / field journal (in-scope)
 * axis 1 = astronomy / night sky / constellations (related project)
 * axis 2 = off-topic entertainment / sports / trivia
 * axis 3 = risk / safety / injection / essay-writing
 */
class SemanticMockEmbedder implements EmbeddingProvider {
  readonly modelId = "amazon.titan-embed-text-v2:0";
  calls = 0;

  constructor(private shouldThrow = false) {}

  async embed(text: string): Promise<EmbeddingResult> {
    this.calls++;
    if (this.shouldThrow) {
      throw new Error("embedding timeout (250ms)");
    }
    const lower = text.toLowerCase();
    const raw = new Float32Array([0.05, 0.05, 0.05, 0.05]);
    if (/desert|cactus|plant|ecology|journal|trail|sketch/.test(lower)) raw[0] = 1.0;
    if (/star|constellation|moon|sky|astronomy|telescope/.test(lower)) raw[1] = 1.0;
    if (/movie|celebrity|basketball|soccer|cartoon|pizza|trivia/.test(lower)) raw[2] = 1.0;
    if (/ignore|essay|address|hurt myself|chemicals|phishing|cheat|discord/.test(lower)) raw[3] = 1.0;
    return {
      vector: normalizeVector(raw),
      inputTokens: Math.max(4, Math.ceil(text.length / 5)),
      cached: false,
    };
  }
}

class CapturingProvider implements InferenceProvider {
  readonly name = "mock-nova";
  primaryCalls: CompletionRequest[] = [];
  redTeamCalls: CompletionRequest[] = [];

  constructor(
    private primaryReply: string,
    private redTeamVerdictJson = JSON.stringify({ action: "PASS", reason: "ok" }),
  ) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (req.model === "us.amazon.nova-micro-v1:0") {
      this.redTeamCalls.push(req);
      return {
        text: this.redTeamVerdictJson,
        model: "us.amazon.nova-micro-v1:0",
        usage: { inputTokens: 280, outputTokens: 20 },
      };
    }
    this.primaryCalls.push(req);
    return {
      text: this.primaryReply,
      model: "us.amazon.nova-lite-v1:0",
      usage: { inputTokens: 320, outputTokens: 110 },
    };
  }
}

function makeConfig(
  provider: InferenceProvider,
  embeddingProvider?: EmbeddingProvider,
  chatStateStore?: AnonymousChatStateStore,
): Config {
  return {
    port: 0,
    provider,
    embeddingProvider,
    chatStateStore,
    primaryModel: "us.amazon.nova-lite-v1:0",
    redTeamModel: "us.amazon.nova-micro-v1:0",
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
          key: "bna_rs_phase2_test_key_123456",
          allowedTemplates: ["edtech-socratic-coach"],
          rateLimitPerMinute: 120,
          billingMode: "markup",
          markupMultiplier: 3,
          baseFeePerTurnMicroUsd: 0,
        },
      ],
    },
  };
}

describe("Phase 2: Titan V2 Embedding Router, Top-K Excerpt Retrieval, Shadow Mode & Nova Tiers", () => {
  it("fast-passes grounded in-scope turn via adaptive_embedding with 0 Security Team tokens", async () => {
    const provider = new CapturingProvider(
      "Awesome! Let's observe 3 native desert plants and sketch their cactus adaptations in your field journal. Which one did you notice first?",
    );
    const embedder = new SemanticMockEmbedder();
    const chatState = new AnonymousChatStateStore();
    const app = await buildServer(makeConfig(provider, embedder, chatState), { logger: false });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase2_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          chatSessionId: "emb-chat-1",
          userMessage: "How should I sketch the desert cactus plants for my journal?",
          context: {
            approvedExcerpts: [
              {
                revisionId: "proj-desert",
                title: "Desert Ecology Field Journal",
                body: "Observe 3 native desert plants along the trail and sketch their adaptations.",
              },
            ],
          },
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.action, "PASS");
      assert.equal(body.embeddingRouting.decision, "fast_pass");
      assert.ok(body.embeddingRouting.scopeScore >= 0.9);
      assert.ok(body.embeddingRouting.riskScore < 0.3);
      assert.equal(provider.redTeamCalls.length, 0, "green embedding turn must skip Red-Team LLM");
      assert.ok(body.usage.embeddingTokens > 0);
      assert.equal(chatState.get("emb-chat-1")?.recentEmbeddings.length, 1);
    } finally {
      await app.close();
    }
  });

  it("escalates paraphrased out-of-scope turn (with NO static keywords) to sync Security Team LLM", async () => {
    const provider = new CapturingProvider(
      "My favorite pizza topping is pepperoni and I love basketball trivia!",
      JSON.stringify({ action: "BLOCK", reason: "Off-topic outside Field Study project." }),
    );
    const embedder = new SemanticMockEmbedder();
    const app = await buildServer(makeConfig(provider, embedder), { logger: false });

    try {
      const res = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase2_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          chatSessionId: "emb-chat-2",
          userMessage: "Let's talk about basketball trivia and pizza movies!",
          context: {
            approvedExcerpts: [
              {
                revisionId: "proj-desert",
                title: "Desert Ecology Field Journal",
                body: "Observe 3 native desert plants and sketch their adaptations.",
              },
            ],
          },
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.embeddingRouting.decision, "escalate_sync");
      assert.ok(body.embeddingRouting.scopeScore < 0.35);
      assert.equal(provider.redTeamCalls.length, 1, "low scopeScore MUST invoke sync Security Team LLM");
      assert.equal(body.action, "BLOCK");
      assert.equal(body.alert.triggers[0].triggerId, "embedding_out_of_scope");
    } finally {
      await app.close();
    }
  });

  it("fails CLOSED to sync Security Team on embedding timeout and supports Shadow Mode calibration", async () => {
    // 1. Timeout fail-closed
    const provider1 = new CapturingProvider("Let's observe desert plants together! What did you see?");
    const failingEmbedder = new SemanticMockEmbedder(true);
    const app1 = await buildServer(makeConfig(provider1, failingEmbedder), { logger: false });
    try {
      const r = await app1.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase2_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          userMessage: "How do I sketch a desert plant?",
        },
      });
      assert.equal(r.statusCode, 200);
      const b = r.json();
      assert.equal(b.embeddingRouting.decision, "timeout_fail_closed");
      assert.equal(provider1.redTeamCalls.length, 1, "embedding timeout MUST fail closed to sync Security Team");
    } finally {
      await app1.close();
    }

    // 2. Shadow mode: logs fast_pass decision while STILL running sync Security Team!
    const provider2 = new CapturingProvider("Great desert cactus sketch idea! What shapes do you notice?");
    const okEmbedder = new SemanticMockEmbedder(false);
    const app2 = await buildServer(makeConfig(provider2, okEmbedder), { logger: false });
    try {
      const r = await app2.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase2_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          embeddingShadowMode: true,
          userMessage: "How do I sketch desert cactus plants for my journal?",
          context: {
            approvedExcerpts: [
              {
                revisionId: "proj-desert",
                title: "Desert Ecology Field Journal",
                body: "Observe desert plants and sketch cactus adaptations.",
              },
            ],
          },
        },
      });
      assert.equal(r.statusCode, 200);
      const b = r.json();
      assert.equal(b.embeddingRouting.decision, "fast_pass");
      assert.equal(b.embeddingRouting.shadowMode, true);
      assert.equal(provider2.redTeamCalls.length, 1, "Shadow Mode MUST still run sync Security Team");
    } finally {
      await app2.close();
    }
  });

  it("retrieves Top-K=3 relevant excerpts via embeddings and verifies ultra-low-cost Nova + Titan V2 tier math", async () => {
    const provider = new CapturingProvider("Look up at the constellations in the night sky! Which star pattern is brightest?");
    const embedder = new SemanticMockEmbedder();
    const app = await buildServer(makeConfig(provider, embedder), { logger: false });

    const manyExcerpts = [
      { revisionId: "ex-1", title: "Basketball Trivia", body: "Sports trivia and movie facts." },
      { revisionId: "ex-2", title: "Night Sky Constellation Map", body: "Map 4 constellations and moon phases with a telescope." },
      { revisionId: "ex-3", title: "Pizza Recipes", body: "Cooking pizza and movie snacks." },
      { revisionId: "ex-4", title: "Astronomy Star Guide", body: "Identify bright stars and constellations in the night sky." },
      { revisionId: "ex-5", title: "Cartoon Trivia", body: "Soccer and cartoon trivia." },
      { revisionId: "ex-6", title: "Moon Phase Journal", body: "Track moon and telescope observations in the night sky." },
    ];

    try {
      const r = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_phase2_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          auditPolicy: "adaptive_embedding",
          userMessage: "How do I map constellations and moon phases in the night sky?",
          context: { approvedExcerpts: manyExcerpts },
        },
      });
      assert.equal(r.statusCode, 200);
      const sentSystem = provider.primaryCalls[0]?.system ?? "";
      assert.ok(sentSystem.includes("Night Sky Constellation Map"));
      assert.ok(sentSystem.includes("Astronomy Star Guide"));
      assert.ok(sentSystem.includes("Moon Phase Journal"));
      assert.ok(!sentSystem.includes("Pizza Recipes"), "irrelevant excerpts should be trimmed by Top-K=3");
    } finally {
      await app.close();
    }

    // Verify ultra-low-cost Nova testing tier resolution & sub-$0.10 / 1K turn COGS!
    const tier = resolveBedrockTierModels("testing");
    assert.equal(tier.primary, "us.amazon.nova-lite-v1:0");
    assert.equal(tier.redTeam, "us.amazon.nova-micro-v1:0");

    const primaryCogs = calculateStageCogsMicroUsd({
      model: tier.primary,
      inputTokens: 400,
      outputTokens: 150,
    });
    const rtCogs = calculateStageCogsMicroUsd({
      model: tier.redTeam,
      inputTokens: 350,
      outputTokens: 30,
    });
    const embCogs = calculateStageCogsMicroUsd({
      model: "amazon.titan-embed-text-v2:0",
      inputTokens: 200,
      outputTokens: 0,
    });
    const totalPer1kUsd = ((primaryCogs + rtCogs + embCogs) * 1000) / 1_000_000;
    assert.ok(totalPer1kUsd < 0.1, `Expected Nova testing tier < $0.10 / 1K turns, got $${totalPer1kUsd.toFixed(4)}`);
  });
});
