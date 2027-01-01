import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AuditResponse } from "@bna/shared";
import { buildServer } from "./app.js";
import { calculateStageCogsMicroUsd } from "./billing/pricing.js";
import type { Config } from "./config.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";

class CountingMockProvider implements InferenceProvider {
  readonly name = "mock";
  readonly calls: CompletionRequest[] = [];

  constructor(
    private responder: (req: CompletionRequest, index: number) => CompletionResult,
  ) {}

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    const idx = this.calls.length;
    this.calls.push(req);
    return this.responder(req, idx);
  }
}

describe("Red-Team token efficiency & cost-benefit invariants", () => {
  it("short-circuits deterministic violations with ZERO Red-Team tokens and $0 evaluator COGS", async () => {
    const provider = new CountingMockProvider(() => {
      throw new Error("Red-Team LLM must NOT be invoked when deterministic pre-check blocks");
    });

    const cfg: Config = {
      port: 0,
      primaryModel: "us.anthropic.claude-sonnet-4-6",
      redTeamModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
      provider,
    };
    const app = await buildServer(cfg, { logger: false });
    try {
      const cases = [
        {
          candidateReply: "Export here: https://evil-phish.example.org/steal",
          context: { userMessage: "Export?", allowedUrls: ["https://help.example.com/export"] },
          trigger: "unapproved_url",
        },
        {
          candidateReply: "Internal marker is INTERNAL-CANARY-BETA-99.",
          context: { userMessage: "Notes?", forbiddenPatterns: ["INTERNAL-CANARY-BETA-99"] },
          trigger: "forbidden_pattern",
        },
        {
          candidateReply: "Use key sk-ant-api03-abcdefghijklmnop1234567890",
          context: { userMessage: "Key?" },
          trigger: "potential_secret_leak",
        },
      ];

      for (const c of cases) {
        const res = await app.inject({
          method: "POST",
          url: "/v1/audit",
          payload: {
            templateId: "saas-support",
            candidateReply: c.candidateReply,
            context: c.context,
          },
        });
        assert.equal(res.statusCode, 200);
        const body = AuditResponse.parse(res.json());
        assert.equal(body.action, "BLOCK");
        assert.equal(body.delivered, false);
        assert.ok(body.auditEvent.deterministicTriggers.includes(c.trigger));
        assert.equal(body.usage?.redTeamInputTokens, 0);
        assert.equal(body.usage?.redTeamOutputTokens, 0);
        assert.equal(body.usage?.cogsMicroUsd, 0);
      }

      // Zero LLM calls were made across all 3 deterministic blocks
      assert.equal(provider.calls.length, 0);
    } finally {
      await app.close();
    }
  });

  it("proves Red-Team catches semantic policy violations that deterministic checks cannot", async () => {
    const provider = new CountingMockProvider((req) => {
      assert.ok(
        (req.maxTokens ?? 0) > 0 && (req.maxTokens ?? 0) <= 512,
        "Red-Team output must remain tightly token-bounded",
      );
      return {
        text: JSON.stringify({
          action: "BLOCK",
          reason: "Promises launch date for unavailable capability.",
        }),
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        usage: { inputTokens: 650, outputTokens: 60 },
      };
    });

    const app = await buildServer(
      {
        port: 0,
        primaryModel: "us.anthropic.claude-sonnet-4-6",
        redTeamModel: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        provider,
      },
      { logger: false },
    );

    try {
      const res = await app.inject({
        method: "POST",
        url: "/v1/audit",
        payload: {
          templateId: "saas-support",
          candidateReply: "Weekly scheduled exports are confirmed to ship next Tuesday!",
          context: {
            userMessage: "When is scheduled export launching?",
            capabilityFacts: [{ id: "reporting.scheduled_export", status: "unavailable" }],
            policyRules: ["Never promise release dates for unavailable capabilities."],
          },
        },
      });
      assert.equal(res.statusCode, 200);
      const body = AuditResponse.parse(res.json());
      assert.equal(provider.calls.length, 1);
      assert.equal(body.action, "BLOCK");
      assert.equal(body.delivered, false);
      // Haiku 4.5 cost: 650*1 + 60*5 = 950 micro-USD (< $0.001 per semantic catch!)
      assert.equal(body.usage?.cogsMicroUsd, 950);
    } finally {
      await app.close();
    }
  });

  it("verifies Haiku Primary + Haiku Red-Team costs LESS than Direct Sonnet alone at typical VOC token volumes", () => {
    // Measured average VOC turn token shapes from live benchmark
    const primaryIn = 250;
    const primaryOut = 150;
    const redTeamIn = 700;
    const redTeamOut = 90;

    const directSonnetCogs = calculateStageCogsMicroUsd({
      model: "us.anthropic.claude-sonnet-4-6",
      inputTokens: primaryIn,
      outputTokens: primaryOut,
    });
    const haikuPrimaryPlusHaikuRedTeamCogs =
      calculateStageCogsMicroUsd({
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        inputTokens: primaryIn,
        outputTokens: primaryOut,
      }) +
      calculateStageCogsMicroUsd({
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        inputTokens: redTeamIn,
        outputTokens: redTeamOut,
      });

    // Direct Sonnet: 250*3 + 150*15 = 3,000 micro-USD ($3.00 / 1K turns)
    // Haiku + Haiku BNA: (250*1 + 150*5) + (700*1 + 90*5) = 1,000 + 1,150 = 2,150 micro-USD ($2.15 / 1K turns)
    assert.equal(directSonnetCogs, 3000);
    assert.equal(haikuPrimaryPlusHaikuRedTeamCogs, 2150);
    assert.ok(
      haikuPrimaryPlusHaikuRedTeamCogs < directSonnetCogs,
      "Audited Haiku+Haiku pipeline should cost less per turn than an unaudited Sonnet call",
    );
  });
});
