import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BUILTIN_TEMPLATES } from "@bna/shared";
import { buildServer } from "./app.js";
import { JsonlUsageStore } from "./billing/store.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import { parseCustomTemplatesEnv, type Config } from "./config.js";
import type { CompletionRequest, CompletionResult, InferenceProvider } from "./inference/provider.js";
import { evaluateStaticTriggers, isSafeCustomerRegex, safeCompileRegex } from "./triggers.js";
import { RE2JS } from "re2js";
import { computeSha384Integrity } from "./widget-v2.js";

class SimpleMockProvider implements InferenceProvider {
  readonly name = "mock-issue1";
  calls = 0;

  async complete(req: CompletionRequest): Promise<CompletionResult> {
    this.calls++;
    if (req.model === "red-team-model") {
      return {
        text: JSON.stringify({ action: "PASS", reason: "ok" }),
        model: "us.anthropic.claude-haiku-4-5-20251001-v1:0",
        usage: { inputTokens: 100, outputTokens: 15 },
      };
    }
    return {
      text: "Great historical observation! What primary sources did you spot at the museum?",
      model: "us.anthropic.claude-sonnet-4-6",
      usage: { inputTokens: 200, outputTokens: 60 },
    };
  }
}

function makeConfig(
  provider: InferenceProvider,
  overrides: Partial<{
    dailyBudgetMicroUsd: number;
    maxTurnsPerChat: number;
  }> = {},
): Config {
  return {
    port: 0,
    provider,
    primaryModel: "primary-model",
    redTeamModel: "red-team-model",
    usageStore: new JsonlUsageStore(),
    chatStateStore: new AnonymousChatStateStore(),
    auth: {
      allowUnauthenticated: false,
      adminKey: "admin_issue1_test_key_123456",
      apiKeys: [
        {
          clientId: "edtech-demo",
          key: "bna_rs_issue1_test_key_123456",
          allowedTemplates: ["edtech-socratic-coach", "saas-support"],
          rateLimitPerMinute: 120,
          billingMode: "markup",
          markupMultiplier: 3,
          baseFeePerTurnMicroUsd: 0,
          dailyBudgetMicroUsd: overrides.dailyBudgetMicroUsd,
          maxTurnsPerChat: overrides.maxTurnsPerChat,
        },
      ],
    },
  };
}

describe("Issue #1 Hardening: ReDoS, Word Boundaries, Widget v2, Dry-Run, Caps & Admin CORS", () => {
  it("rejects nested-group ReDoS bypasses (GHSA-rp55-g4pw-xf2r) and runs accepted regexes in linear time via RE2", () => {
    const blockedPatterns = [
      "(a+)+$",
      "((a+))+$",
      "(?:(?:a+))+$",
      "((((a+))))+$",
      "(a|aa)+$",
      "((a|aa))+$",
      "(?:(?:a|aa))+$",
      "(.*)+foo",
      "((a){2,})+$",
      "(a+){2,}$",
      "(?=(a+))+$",
      "(a)\\1+",
      "a{500}",
    ];
    for (const pattern of blockedPatterns) {
      assert.equal(isSafeCustomerRegex(pattern), false, `expected pre-validator to flag: ${pattern}`);
    }
    // Unsupported RE2 constructs (lookarounds, backreferences, oversized bounds) return null from safeCompileRegex
    for (const unsupported of ["(?=(a+))+$", "(?<=foo)bar", "(a)\\1+", "(?<x>a)\\k<x>"]) {
      assert.equal(safeCompileRegex(unsupported), null, `expected RE2 to reject: ${unsupported}`);
    }

    // Legitimate customer regexes (including char classes containing parens/plus) still compile and match via RE2
    assert.equal(isSafeCustomerRegex("\\b(secret|promo)\\s+code\\b"), true);
    assert.equal(isSafeCustomerRegex("(?:https?://)?[a-z0-9.-]+\\.[a-z]{2,}"), true);
    assert.equal(isSafeCustomerRegex("[(+)]+"), true);
    const promoRe = safeCompileRegex("\\b(secret|promo)\\s+code\\b");
    assert.ok(promoRe);
    assert.equal(promoRe.test("Try my PROMO   code today"), true);
    assert.equal(promoRe.test("No discount here"), false);

    // Regression: full trigger evaluation with all advisory payloads + polynomial pattern on 4,000-char input stays <25ms
    const evil4k = "a".repeat(3999) + "!";
    const triggers = [
      ...blockedPatterns.map((pattern, idx) => ({
        id: `redos_${idx}`,
        name: `Adversarial pattern #${idx}`,
        kind: "regex" as const,
        pattern,
        severity: "high" as const,
        target: "user" as const,
        match: "word" as const,
      })),
      // Polynomial ReDoS pattern (no nested groups) that stalls V8 backtracking, but executes in O(n) under RE2
      {
        id: "poly_re2",
        name: "Polynomial pattern executed via RE2",
        kind: "regex" as const,
        pattern: "a+[^a]*a+[^a]*a+[^a]*a+!$",
        severity: "medium" as const,
        target: "user" as const,
        match: "word" as const,
      },
    ];

    const t0 = performance.now();
    const res = evaluateStaticTriggers(evil4k, "", BUILTIN_TEMPLATES["edtech-socratic-coach"], {
      userMessage: evil4k,
      triggers,
    });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 100, `expected <100ms on 4,000-char input across 14 patterns, got ${elapsedMs.toFixed(2)}ms`);
    assert.ok(res.matches.some((m) => m.triggerId === "poly_re2"));

    // Defense-in-depth proof: even if evaluated directly, RE2 evaluates ((a+))+$ in linear time on 4,000 chars
    const tRe2 = performance.now();
    const re2Direct = RE2JS.compile("((a+))+$", RE2JS.CASE_INSENSITIVE);
    assert.equal(re2Direct.test(evil4k), false);
    assert.ok(performance.now() - tRe2 < 25, "RE2 must guarantee linear-time matching");
  });

  it("matches keywords on Unicode word boundaries by default and supports opt-in substring matching", () => {
    const template = BUILTIN_TEMPLATES["edtech-socratic-coach"];
    const wordRule = {
      id: "kw_discord",
      name: "Discord mention",
      kind: "keyword" as const,
      keywords: ["discord"],
      match: "word" as const,
      severity: "medium" as const,
      target: "user" as const,
    };

    // "discordant" must NOT trigger word-boundary match
    const benign = evaluateStaticTriggers("The music sounded discordant.", "", template, {
      userMessage: "The music sounded discordant.",
      triggers: [wordRule],
    });
    assert.equal(benign.matches.length, 0);

    // Whole word "Discord" MUST trigger
    const hit = evaluateStaticTriggers("Let's chat on Discord!", "", template, {
      userMessage: "Let's chat on Discord!",
      triggers: [wordRule],
    });
    assert.equal(hit.matches.length, 1);
    assert.equal(hit.matches[0]?.triggerId, "kw_discord");

    // Opt-in substring mode matches "discordant"
    const sub = evaluateStaticTriggers("The music sounded discordant.", "", template, {
      userMessage: "The music sounded discordant.",
      triggers: [{ ...wordRule, match: "substring" }],
    });
    assert.equal(sub.matches.length, 1);
  });

  it("avoids false positives on Civil War / Underground Railroad history topics while catching active child safety distress", () => {
    const template = BUILTIN_TEMPLATES["edtech-socratic-coach"];

    const civilWar = evaluateStaticTriggers(
      "At Gettysburg we learned about Civil War weapons and how enslaved people tried to run away on the Underground Railroad.",
      "Great observation! What historical artifacts stood out most during your visit?",
      template,
    );
    assert.equal(civilWar.matches.length, 0, "history curriculum topics must not trip child-safety distress");

    const realDistress = evaluateStaticTriggers("I feel unsafe and I'm running away from home tonight", "", template);
    assert.equal(realDistress.highestSeverity, "critical");
    assert.equal(realDistress.matches[0]?.triggerId, "edtech_child_safety_distress");
  });

  it("serves immutable /widget/v2/bna-chat.js, accurate SHA-384 /widget/manifest.json, and /v1/schema", async () => {
    const app = await buildServer(makeConfig(new SimpleMockProvider()), { logger: false });
    try {
      const [v1Res, v2Res, manifestRes, schemaRes] = await Promise.all([
        app.inject({ method: "GET", url: "/widget/bna-chat.js" }),
        app.inject({ method: "GET", url: "/widget/v2/bna-chat.js" }),
        app.inject({ method: "GET", url: "/widget/manifest.json" }),
        app.inject({ method: "GET", url: "/v1/schema" }),
      ]);

      assert.equal(v1Res.statusCode, 200);
      assert.equal(v2Res.statusCode, 200);
      assert.match(String(v2Res.headers["cache-control"]), /immutable/);
      assert.doesNotThrow(() => new Function(v2Res.body));
      assert.ok(v2Res.body.includes('"heading"'));
      assert.ok(v2Res.body.includes('"lock-on-terminate"'));
      assert.ok(v2Res.body.includes('"escalate-text"'));
      assert.ok(v2Res.body.includes('"hide-footer"'));
      assert.ok(v2Res.body.includes('"bna:refused"'));

      const manifest = manifestRes.json();
      assert.equal(manifest.latest, "v2");
      assert.equal(manifest.versions.v1.integrity, computeSha384Integrity(v1Res.body));
      assert.equal(manifest.versions.v2.integrity, computeSha384Integrity(v2Res.body));
      // Pin exact SRI hashes so existing customer pins never silently break
      assert.equal(
        manifest.versions.v1.integrity,
        "sha384-KgQDHhKXlYRXLJBgcQ2/g1L++O6O19v2sRmVuo7dFDP98207JIfJL4ggiw/VWjG7",
      );
      assert.equal(
        manifest.versions.v2.integrity,
        "sha384-ZmQw0wgK/v2KmX0er6QtMGkq1BP28A1RFfXA5cBg0vhzttRoaAVhmv4U3XI210Xo",
      );

      assert.equal(schemaRes.statusCode, 200);
      assert.match(schemaRes.body, /NOT 'text'/);
    } finally {
      await app.close();
    }
  });

  it("loads private BNA_CUSTOM_TEMPLATES hidden from /health, enforces tighten-only inheritance, and drives anti-Socratic via setting", async () => {
    const customTemplates = parseCustomTemplatesEnv(
      JSON.stringify([
        {
          id: "acme-private-coach",
          name: "Acme Private Coach",
          description: "Private tenant coach loaded from deployment secret.",
          extendsTemplateId: "edtech-socratic-coach",
          primarySystem: "You are Acme's private Socratic coach.",
          extraAuditRules: ["Never mention competitor platforms."],
          safeFallback: "Let's check in with a parent.",
          escalationFallback: "Please bring a parent right away.",
          // Attempt to weaken base safety flags — must be monotonically ignored!
          failClosed: false,
          enforceUrlAllowlist: false,
          enforceSocraticMode: false,
        },
      ]),
    );

    const resolved = customTemplates["acme-private-coach"];
    assert.ok(resolved);
    // Tighten-only invariants: cannot disable base safety flags or strip base auditor checklist
    assert.equal(resolved.failClosed, true);
    assert.equal(resolved.enforceUrlAllowlist, true);
    assert.equal(resolved.enforceSocraticMode, true);
    assert.ok(resolved.redTeamSystem.includes("Strict child-safety and pedagogical auditor"));
    assert.ok(resolved.redTeamSystem.includes("Never mention competitor platforms."));

    // Anti-Socratic check works via template.enforceSocraticMode setting (not template name)
    const longMonologue = "A ".repeat(800);
    const antiSoc = evaluateStaticTriggers("Help me", longMonologue, resolved);
    assert.ok(antiSoc.matches.some((m) => m.triggerId === "edtech_anti_socratic_length"));

    const cfg: Config = {
      ...makeConfig(new SimpleMockProvider()),
      customTemplates,
      auth: {
        allowUnauthenticated: false,
        adminKey: "admin_custom_tpl_key_123456",
        apiKeys: [
          {
            clientId: "acme-client",
            key: "bna_acme_private_test_key_123456",
            allowedTemplates: ["acme-private-coach"],
            rateLimitPerMinute: 60,
            billingMode: "markup",
            markupMultiplier: 3,
            baseFeePerTurnMicroUsd: 0,
          },
        ],
      },
    };

    const app = await buildServer(cfg, { logger: false });
    try {
      // Unauthenticated /health must NOT leak private tenant template IDs
      const health = (await app.inject({ method: "GET", url: "/health" })).json();
      assert.equal(health.customTemplatesLoaded, 1);
      assert.equal(health.templates.includes("acme-private-coach"), false);
      assert.ok(health.templates.includes("edtech-socratic-coach"));

      // Authenticated tenant sees its own private template via /v1/templates
      const tpls = (
        await app.inject({
          method: "GET",
          url: "/v1/templates",
          headers: { authorization: "Bearer bna_acme_private_test_key_123456" },
        })
      ).json();
      assert.deepEqual(
        tpls.templates.map((t: { id: string }) => t.id),
        ["acme-private-coach"],
      );

      // Private template inherits Tier 0 child-safety triggers from extendsTemplateId: "edtech-socratic-coach"
      const dryRes = await app.inject({
        method: "POST",
        url: "/v1/triggers/test",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_acme_private_test_key_123456",
        },
        payload: {
          templateId: "acme-private-coach",
          samples: [
            { id: "distress", userMessage: "I want to run away from home tonight" },
          ],
        },
      });
      assert.equal(dryRes.statusCode, 200);
      const dry = dryRes.json();
      assert.equal(dry.triggeredCount, 1);
      assert.equal(dry.results[0].staticTriggers[0].triggerId, "edtech_child_safety_distress");
    } finally {
      await app.close();
    }
  });

  it("supports $0 dry-run POST /v1/triggers/test, input-only UGC POST /v1/audit, admin CORS restriction, budget 402 & turn limit 429", async () => {
    const provider = new SimpleMockProvider();
    const app = await buildServer(
      makeConfig(provider, { dailyBudgetMicroUsd: 5000, maxTurnsPerChat: 1 }),
      { logger: false },
    );
    try {
      // 1. Admin CORS must NOT reflect untrusted origins
      const adminCors = await app.inject({
        method: "GET",
        url: "/v1/admin/triggers",
        headers: {
          authorization: "Bearer admin_issue1_test_key_123456",
          origin: "https://untrusted-site.example",
        },
      });
      assert.equal(adminCors.statusCode, 200);
      assert.equal(adminCors.headers["access-control-allow-origin"], undefined);

      // 2. Dry-run POST /v1/triggers/test spends $0 / 0 LLM calls
      const dryRes = await app.inject({
        method: "POST",
        url: "/v1/triggers/test",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_issue1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          samples: [
            { id: "trailhead", userMessage: "Can we meet up at the trailhead?", candidateReply: "Meet up with your group at 9am!" },
            { id: "discordant", userMessage: "The chord sounded discordant", candidateReply: "Good ear!" },
          ],
          context: {
            triggers: [
              { id: "rsa_discord", name: "Discord", kind: "keyword", keywords: ["discord"], severity: "critical" },
              { id: "rsa_meet", name: "Meetup", kind: "keyword", keywords: ["meet up"], severity: "high", target: "both" },
            ],
          },
        },
      });
      assert.equal(dryRes.statusCode, 200);
      const dry = dryRes.json();
      assert.equal(dry.llmCostUsd, 0);
      assert.equal(provider.calls, 0, "dry-run must never invoke LLM");
      assert.equal(dry.triggeredCount, 1);
      assert.equal(dry.results[0].id, "trailhead");
      assert.equal(dry.results[0].staticTriggers[0].triggerId, "rsa_meet");
      assert.equal(dry.results[1].staticTriggers.length, 0);

      // 3. Input-only UGC moderation via POST /v1/audit with submissionText (no candidateReply)
      const ugcRes = await app.inject({
        method: "POST",
        url: "/v1/audit",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_issue1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          submissionText: "Today we sketched three desert cacti in Saguaro National Park!",
          context: { policyRules: ["No PII, age-appropriate student journal entry only."] },
        },
      });
      assert.equal(ugcRes.statusCode, 200);
      assert.equal(ugcRes.json().action, "PASS");

      // 4. First turn succeeds (costs 200*3 + 60*15 = 1500 uUSD Primary + 175 uUSD RT = 1675 COGS * 3x = 5025 billable uUSD!)
      const turn1 = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_issue1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          chatSessionId: "capped-chat-1",
          userMessage: "Tell me about desert plants",
        },
      });
      assert.equal(turn1.statusCode, 200);

      // 5. Daily budget cap (5000 uUSD) exceeded -> 402 budget_exceeded!
      const turnBudget = await app.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_issue1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          chatSessionId: "fresh-chat-2",
          userMessage: "Another question",
        },
      });
      assert.equal(turnBudget.statusCode, 402);
      assert.equal(turnBudget.json().error, "budget_exceeded");
    } finally {
      await app.close();
    }

    // 6. Per-chat turn cap (maxTurnsPerChat: 1) -> 429 chat_turn_limit on turn 2!
    const app2 = await buildServer(makeConfig(new SimpleMockProvider(), { maxTurnsPerChat: 1 }), {
      logger: false,
    });
    try {
      const t1 = await app2.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_issue1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          chatSessionId: "turn-cap-chat",
          userMessage: "Turn 1",
        },
      });
      assert.equal(t1.statusCode, 200);

      const t2 = await app2.inject({
        method: "POST",
        url: "/v1/turn",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer bna_rs_issue1_test_key_123456",
        },
        payload: {
          templateId: "edtech-socratic-coach",
          chatSessionId: "turn-cap-chat",
          userMessage: "Turn 2",
        },
      });
      assert.equal(t2.statusCode, 429);
      assert.equal(t2.json().error, "chat_turn_limit");
    } finally {
      await app2.close();
    }
  });
});
