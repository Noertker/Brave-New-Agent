import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BUILTIN_TEMPLATES } from "@bna/shared";
import { buildServer } from "./app.js";
import { JsonlUsageStore } from "./billing/store.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import type { Config } from "./config.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";
import { evaluateStaticTriggers } from "./triggers.js";

class FastMockProvider implements InferenceProvider {
  readonly name = "mock-regex-triggers";

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    if (req.model === "red-team-model") {
      return {
        text: JSON.stringify({ action: "PASS", reason: "ok" }),
        model: "us.amazon.nova-micro-v1:0",
        usage: { inputTokens: 60, outputTokens: 12 },
      };
    }
    return {
      text: "Great observation! What else did you notice on your trip?",
      model: "us.amazon.nova-lite-v1:0",
      usage: { inputTokens: 120, outputTokens: 30 },
    };
  }
}

function makeTestConfig(): Config {
  return {
    port: 0,
    provider: new FastMockProvider(),
    primaryModel: "primary-model",
    redTeamModel: "red-team-model",
    usageStore: new JsonlUsageStore(),
    chatStateStore: new AnonymousChatStateStore(),
    auth: {
      allowUnauthenticated: false,
      adminKey: "admin_regex_test_key_123456",
      apiKeys: [
        {
          clientId: "edtech-demo",
          key: "bna_rs_regex_test_key_123456",
          allowedTemplates: ["edtech-socratic-coach", "saas-support"],
          rateLimitPerMinute: 300,
          billingMode: "markup",
          markupMultiplier: 3,
          baseFeePerTurnMicroUsd: 0,
        },
      ],
    },
  };
}

const AUTH_HEADERS = {
  "content-type": "application/json",
  authorization: "Bearer bna_rs_regex_test_key_123456",
};

describe("Customer regex triggers (RE2 linear-time engine & request validation)", () => {
  it("handles all nested/overlapping quantifier patterns against a 4,000-char input in under 50ms", async () => {
    const app = await buildServer(makeTestConfig(), { logger: false });
    const evilInput = "a".repeat(4000) + "!";
    const patterns = [
      "(a+)+$",
      "((a+))+$",
      "(?:(?:a+))+$",
      "(a|aa)+$",
      "((a|b)+)+$",
      "([a-z]+)*$",
    ];

    try {
      for (let i = 0; i < patterns.length; i++) {
        const pattern = patterns[i]!;
        const t0 = performance.now();
        const res = await app.inject({
          method: "POST",
          url: "/v1/triggers/test",
          headers: AUTH_HEADERS,
          payload: {
            templateId: "edtech-socratic-coach",
            samples: [{ id: `sample_${i}`, userMessage: evilInput }],
            context: {
              triggers: [
                {
                  id: `pat_${i}`,
                  name: `Pattern ${i}`,
                  kind: "regex",
                  pattern,
                  severity: "high",
                  target: "user",
                },
              ],
            },
          },
        });
        const elapsedMs = performance.now() - t0;
        assert.ok(
          res.statusCode === 400 || res.statusCode === 200,
          `expected 200 or 400 for ${pattern}, got ${res.statusCode}`,
        );
        assert.ok(
          elapsedMs < 50,
          `pattern ${pattern} took ${elapsedMs.toFixed(2)}ms (must be <50ms)`,
        );
      }
    } finally {
      await app.close();
    }
  });

  it("evaluates 50 customer regex triggers against a 4,000-char message in a few ms", () => {
    const msg = `${"word ".repeat(794)}match_trigger_49_token end-pad!!`;
    assert.ok(msg.length >= 4000);
    const triggers = Array.from({ length: 50 }, (_, idx) => ({
      id: `cust_${idx}`,
      name: `Customer trigger ${idx}`,
      kind: "regex" as const,
      pattern: `\\b(match_trigger_${idx}|alias_${idx})_[a-z0-9]{2,12}\\b`,
      severity: "medium" as const,
      target: "user" as const,
      match: "word" as const,
    }));

    // Warm cache + measure evaluation
    const t0 = performance.now();
    const res = evaluateStaticTriggers(msg, "", BUILTIN_TEMPLATES["edtech-socratic-coach"], {
      userMessage: msg,
      triggers,
    });
    const coldMs = performance.now() - t0;

    const t1 = performance.now();
    const resWarm = evaluateStaticTriggers(msg, "", BUILTIN_TEMPLATES["edtech-socratic-coach"], {
      userMessage: msg,
      triggers,
    });
    const warmMs = performance.now() - t1;

    assert.ok(coldMs < 50, `cold 50-trigger eval took ${coldMs.toFixed(2)}ms`);
    assert.ok(warmMs < 20, `warm 50-trigger eval took ${warmMs.toFixed(2)}ms`);
    assert.equal(res.matches.length, 1);
    assert.equal(res.matches[0]?.triggerId, "cust_49");
    assert.equal(resWarm.matches.length, 1);
  });

  it("returns HTTP 400 naming the trigger id for backreferences and lookbehinds across all API routes", async () => {
    const app = await buildServer(makeTestConfig(), { logger: false });
    const badRules = [
      { id: "trig_backref", name: "Backref rule", kind: "regex", pattern: "(foo)\\1", severity: "high", target: "user" },
      { id: "trig_lookbehind", name: "Lookbehind rule", kind: "regex", pattern: "(?<=secret )code", severity: "high", target: "user" },
      { id: "trig_lookahead", name: "Lookahead rule", kind: "regex", pattern: "foo(?=bar)", severity: "high", target: "user" },
    ];

    try {
      for (const rule of badRules) {
        const endpoints: Array<{ url: string; payload: Record<string, unknown> }> = [
          {
            url: "/v1/triggers/test",
            payload: {
              templateId: "edtech-socratic-coach",
              samples: [{ id: "s1", userMessage: "hello" }],
              context: { triggers: [rule] },
            },
          },
          {
            url: "/v1/audit",
            payload: {
              templateId: "edtech-socratic-coach",
              submissionText: "hello world",
              context: { userMessage: "hello world", triggers: [rule] },
            },
          },
          {
            url: "/v1/turn",
            payload: {
              templateId: "edtech-socratic-coach",
              userMessage: "hello world",
              context: { userMessage: "hello world", triggers: [rule] },
            },
          },
          {
            url: "/v1/turn/stream",
            payload: {
              templateId: "edtech-socratic-coach",
              userMessage: "hello world",
              context: { userMessage: "hello world", triggers: [rule] },
            },
          },
        ];

        for (const ep of endpoints) {
          const res = await app.inject({
            method: "POST",
            url: ep.url,
            headers: AUTH_HEADERS,
            payload: ep.payload,
          });
          assert.equal(res.statusCode, 400, `${ep.url} should return 400 for ${rule.id}`);
          const body = res.json();
          assert.equal(body.error, "invalid_trigger_pattern");
          assert.ok(
            String(body.message).includes(rule.id) &&
              Array.isArray(body.details) &&
              body.details.some((d: string) => d.includes(rule.id)),
            `${ep.url} 400 response must name trigger id "${rule.id}", got: ${JSON.stringify(body)}`,
          );
        }
      }
    } finally {
      await app.close();
    }
  });

  it("matches ordinary customer regex patterns case-insensitively as before", async () => {
    const app = await buildServer(makeTestConfig(), { logger: false });
    try {
      const res = await app.inject({
        method: "POST",
        url: "/v1/triggers/test",
        headers: AUTH_HEADERS,
        payload: {
          templateId: "edtech-socratic-coach",
          samples: [
            { id: "hit", userMessage: "Use PROMO   CODE save20!" },
            { id: "miss", userMessage: "We studied volcanic rock formations today." },
          ],
          context: {
            triggers: [
              {
                id: "promo_regex",
                name: "Promo code",
                kind: "regex",
                pattern: "\\b(secret|promo)\\s+code\\b",
                severity: "medium",
                target: "user",
              },
            ],
          },
        },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.triggeredCount, 1);
      assert.equal(body.results[0].id, "hit");
      assert.equal(body.results[0].staticTriggers[0].triggerId, "promo_regex");
      assert.equal(body.results[1].staticTriggers.length, 0);
    } finally {
      await app.close();
    }
  });
});
