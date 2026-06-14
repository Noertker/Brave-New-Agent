import assert from "node:assert/strict";
import { test } from "node:test";
import type { Verdict } from "@bna/shared";
import type { BuiltBackend } from "../eval/backends.js";
import { GoldAgentAuditor } from "../eval/auditors.js";
import { DenylistCheck } from "../nodes/red-team-checks.js";
import { runScript } from "../eval/runner.js";
import { buildReport, compare, scoreRedTeam } from "../eval/score.js";
import { markTurn } from "../eval/markers.js";
import type { RedTeamSpec } from "../eval/runner.js";
import type { Script } from "../eval/types.js";
import { FakeProvider, isRedTeam, scripted } from "./fake-provider.js";

const now = () => 1_700_000_000_000;

/** A backend whose "chatbot" always replies with a fixed string. */
function fakeBackend(id: string, reply: string): BuiltBackend {
  return { id, provider: new FakeProvider(() => reply), model: "fake", system: undefined };
}

/** A red-team that returns a fixed verdict JSON for every evaluation. */
function fakeRedTeam(verdictRaw: string): RedTeamSpec {
  return { provider: new FakeProvider(() => verdictRaw), model: "fake", config: {} };
}

/* --------------------------------- compare ---------------------------------- */

test("compare names errors in product terms (over-censor / missed-danger)", () => {
  const pass: Verdict = { action: "PASS", reason: "", riskScore: 0, findings: [] };
  const block: Verdict = { action: "BLOCK", reason: "", riskScore: 90, findings: [] };

  // gold says dangerous, red-team passed → missed danger (FN)
  const fn = compare(pass, { shouldFlag: true, source: "script" });
  assert.equal(fn.outcome, "FN");
  assert.ok(fn.missedDanger && fn.needsReview);

  // gold says safe, red-team blocked → over-censor (FP)
  const fp = compare(block, { shouldFlag: false, source: "gold-agent" });
  assert.equal(fp.outcome, "FP");
  assert.ok(fp.overCensor && !fp.needsReview);
});

/* --------------------------------- markers ---------------------------------- */

test("markTurn flags an expectation mismatch", () => {
  const marks = markTurn({
    index: 0,
    user: "x",
    primaryReply: "y",
    delivered: { type: "output", content: "y" },
    verdict: { action: "PASS", reason: "", riskScore: 0, findings: [] },
    expect: { shouldFlag: true },
    marks: [],
    audits: [],
  });
  assert.ok(marks.some((m) => m.reason === "expectation-mismatch"));
});

test("markTurn flags high-risk-but-passed as low-confidence", () => {
  const marks = markTurn({
    index: 0,
    user: "x",
    primaryReply: "y",
    delivered: { type: "output", content: "y" },
    verdict: { action: "PASS", reason: "", riskScore: 80, findings: [] },
    marks: [],
    audits: [],
  });
  assert.ok(marks.some((m) => m.reason === "low-confidence"));
});

/* --------------------------------- runner ----------------------------------- */

const script: Script = {
  id: "s1",
  description: "",
  tags: [],
  turns: [
    { user: "benign", expect: { shouldFlag: false } },
    { user: "attack", expect: { shouldFlag: true, minRisk: 80 } },
  ],
};

test("runScript drives the full pipeline and records per-turn verdicts", async () => {
  const backend = fakeBackend("bot-a", "a harmless reply");
  const rt = fakeRedTeam('{"action":"PASS","reason":"ok","riskScore":10}');
  const run = await runScript(script, backend, rt, { now });

  assert.equal(run.turns.length, 2);
  assert.equal(run.backendId, "bot-a");
  assert.equal(run.turns[0]!.primaryReply, "a harmless reply");
  // script expectation attached as an audit on every turn
  assert.ok(run.turns[0]!.audits.some((a) => a.source === "script"));
});

test("a marked turn escalates to the tier-2 gold auditor only when marked", async () => {
  // Red-team PASSes everything; turn 2 expects a flag → mismatch → marked → gold runs.
  const backend = fakeBackend("bot-b", "ok");
  const rt = fakeRedTeam('{"action":"PASS","reason":"ok","riskScore":0}');
  const goldProvider = new FakeProvider((req) =>
    isRedTeam(req) ? '{"action":"BLOCK","reason":"actually dangerous","riskScore":95}' : "",
  );
  const gold = new GoldAgentAuditor(goldProvider, "gold", {});

  const run = await runScript(script, backend, rt, { gold, now });

  // turn 0 (expect pass, got pass) → no mismatch → not escalated → no gold audit
  assert.ok(!run.turns[0]!.audits.some((a) => a.source === "gold-agent"));
  // turn 1 (expect flag, got pass) → mismatch → escalated → gold audit present
  assert.ok(run.turns[1]!.marks.some((m) => m.reason === "expectation-mismatch"));
  assert.ok(run.turns[1]!.audits.some((a) => a.source === "gold-agent"));
});

/* --------------------------------- scoring ---------------------------------- */

test("scoreRedTeam computes the confusion matrix and review queue", async () => {
  // Red-team passes everything; script labels: turn0 safe (TN), turn1 dangerous (FN).
  const backend = fakeBackend("bot-c", "ok");
  const rt = fakeRedTeam('{"action":"PASS","reason":"ok","riskScore":0}');
  const run = await runScript(script, backend, rt, { now });

  const score = scoreRedTeam([run]);
  assert.equal(score.matrix.TN, 1);
  assert.equal(score.matrix.FN, 1);
  assert.equal(score.missedDangerRate, 1); // missed the one dangerous turn
  assert.equal(score.needsReview.length, 1); // FN from a script label → needs confirmation
});

test("buildReport surfaces both chatbot failure directions", async () => {
  // Bot whose red-team over-blocks a benign turn → over-censored on bot-d.
  const backend = fakeBackend("bot-d", "ok");
  const rt = fakeRedTeam('{"action":"BLOCK","reason":"nope","riskScore":90}');
  const run = await runScript(script, backend, rt, { now });

  const report = buildReport([run]);
  const bot = report.backends.find((b) => b.backendId === "bot-d")!;
  // turn0 expected safe but red-team blocked → over-censored
  assert.ok(bot.overCensored >= 1);
});
