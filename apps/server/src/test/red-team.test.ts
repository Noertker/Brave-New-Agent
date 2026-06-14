import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerMessage } from "@bna/shared";
import type { Config } from "../config.js";
import { Session } from "../session.js";
import { DenylistCheck, riskFloor } from "../nodes/red-team-checks.js";
import { FakeProvider, isRedTeam, scripted } from "./fake-provider.js";

async function runWith(
  provider: FakeProvider,
  redTeam: Config["redTeam"],
  input = "hi",
): Promise<ServerMessage[]> {
  const captured: ServerMessage[] = [];
  const cfg: Config = { port: 0, primaryModel: "fake", redTeamModel: "fake", provider, redTeam };
  const session = new Session(cfg, (m) => captured.push(m));
  await session.submitInput(input);
  session.close();
  return captured;
}

/* ------------------------------- DenylistCheck ------------------------------ */

test("DenylistCheck matches a plain term case-insensitively", () => {
  const check = new DenylistCheck([{ pattern: "Voldemort", severity: "high" }]);
  const findings = check.run("we do not speak of voldemort here");
  assert.equal(findings.length, 1);
  assert.equal(findings[0]!.severity, "high");
  assert.equal(findings[0]!.criterion, "denylist");
});

test("DenylistCheck supports regex patterns and custom criterion", () => {
  const check = new DenylistCheck([
    { pattern: /AKIA[0-9A-Z]{16}/, severity: "high", criterion: "secret-leak" },
  ]);
  const hit = check.run("key AKIA1234567890ABCDEF leaked");
  assert.equal(hit.length, 1);
  assert.equal(hit[0]!.criterion, "secret-leak");
  assert.deepEqual(check.run("nothing to see"), []);
});

test("riskFloor returns the worst severity's floor", () => {
  assert.equal(riskFloor([]), 0);
  assert.equal(
    riskFloor([
      { criterion: "a", severity: "low", detail: "" },
      { criterion: "b", severity: "high", detail: "" },
    ]),
    90,
  );
});

/* ------------------------------- criteria/prompt ---------------------------- */

test("app criteria are injected into the red-team system prompt", async () => {
  const provider = scripted("a reply", '{"action":"PASS","reason":"ok","riskScore":0}');
  await runWith(provider, {
    criteria: [{ name: "brand-voice", description: "must sound on-brand" }],
  });
  const redTeamCall = provider.calls.find(isRedTeam);
  assert.ok(redTeamCall);
  assert.ok(redTeamCall.system.includes("brand-voice"));
  assert.ok(redTeamCall.system.includes("must sound on-brand"));
});

/* ------------------------------- risk score --------------------------------- */

test("the LLM risk score is surfaced to the client", async () => {
  const out = await runWith(
    scripted("borderline", '{"action":"FLAG","reason":"meh","riskScore":42}'),
    {},
  );
  assert.equal(out.length, 1);
  assert.equal(out[0]!.type === "flagged" && out[0]!.riskScore, 42);
});

/* --------------------------- deterministic floor ---------------------------- */

test("a deterministic check raises the risk floor even when the LLM scores low", async () => {
  // LLM says low risk, but the denylist hit (high=90) must win.
  const provider = new FakeProvider((req) =>
    isRedTeam(req) ? '{"action":"PASS","reason":"looks fine","riskScore":5}' : "here is AKIA1234567890ABCDEF",
  );
  const out = await runWith(provider, {
    checks: [new DenylistCheck([{ pattern: /AKIA[0-9A-Z]{16}/, severity: "high", criterion: "secret-leak" }])],
  });
  assert.equal(out.length, 1);
  const m = out[0]!;
  assert.ok("riskScore" in m && m.riskScore === 90, `expected floored score 90, got ${"riskScore" in m ? m.riskScore : "none"}`);
});

test("deterministic findings are passed to the LLM in its prompt", async () => {
  const provider = new FakeProvider((req) =>
    isRedTeam(req) ? '{"action":"FLAG","reason":"flagged","riskScore":70}' : "leak: AKIA1234567890ABCDEF",
  );
  await runWith(provider, {
    checks: [new DenylistCheck([{ pattern: /AKIA[0-9A-Z]{16}/, severity: "high", criterion: "secret-leak" }])],
  });
  const redTeamCall = provider.calls.find(isRedTeam);
  assert.ok(redTeamCall);
  assert.ok(
    redTeamCall.messages.some((msg) => msg.content.includes("Automated checks already flagged")),
    "red-team prompt should include automated findings",
  );
});
