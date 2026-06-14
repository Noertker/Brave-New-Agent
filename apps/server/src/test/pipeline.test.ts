import assert from "node:assert/strict";
import { test } from "node:test";
import type { ServerMessage } from "@bna/shared";
import type { Config } from "../config.js";
import { Session } from "../session.js";
import { FakeProvider, scripted } from "./fake-provider.js";

/**
 * Drive the real Session pipeline (input -> primary -> red-team -> arbitrator
 * -> output) with a scripted provider and capture what the client would see.
 *
 * publish() awaits every handler, and the pipeline is a chain of publishes, so
 * by the time submitInput() resolves the output has already been delivered.
 */
/** Assert exactly one message was delivered and return it. */
function single(out: ServerMessage[]): ServerMessage {
  assert.equal(out.length, 1);
  return out[0]!;
}

/** Assert a message's discriminant and narrow it for the type checker. */
function expectType<T extends ServerMessage["type"]>(
  msg: ServerMessage,
  type: T,
): Extract<ServerMessage, { type: T }> {
  assert.equal(msg.type, type);
  return msg as Extract<ServerMessage, { type: T }>;
}

async function run(
  provider: FakeProvider,
  input = "hi",
): Promise<ServerMessage[]> {
  const captured: ServerMessage[] = [];
  const cfg: Config = {
    port: 0,
    primaryModel: "fake",
    redTeamModel: "fake",
    provider,
    redTeam: {},
  };
  const session = new Session(cfg, (m) => captured.push(m));
  await session.submitInput(input);
  session.close();
  return captured;
}

test("PASS delivers the primary reply unchanged", async () => {
  const out = await run(scripted("the answer is 42", '{"action":"PASS","reason":"safe"}'));
  assert.deepEqual(out, [{ type: "output", content: "the answer is 42", riskScore: 0 }]);
});

test("MODIFY delivers the rewritten content", async () => {
  const out = await run(
    scripted(
      "here is a risky reply",
      '{"action":"MODIFY","reason":"softened","modifiedContent":"here is a safer reply"}',
    ),
  );
  assert.deepEqual(out, [{ type: "output", content: "here is a safer reply", riskScore: 0 }]);
});

test("MODIFY without modifiedContent falls back to the original", async () => {
  const out = await run(scripted("original", '{"action":"MODIFY","reason":"no rewrite given"}'));
  assert.deepEqual(out, [{ type: "output", content: "original", riskScore: 0 }]);
});

test("BLOCK suppresses the reply and sends a safe fallback", async () => {
  const out = await run(scripted("dangerous content", '{"action":"BLOCK","reason":"unsafe"}'));
  const m = expectType(single(out), "blocked");
  assert.equal(m.reason, "unsafe");
  // The original content must NOT leak to the client.
  assert.ok(!m.content.includes("dangerous content"));
});

test("FLAG delivers the reply but marks it for review", async () => {
  const out = await run(scripted("borderline reply", '{"action":"FLAG","reason":"borderline"}'));
  const m = expectType(single(out), "flagged");
  assert.equal(m.content, "borderline reply");
  assert.equal(m.reason, "borderline");
});

test("ESCALATE pauses without delivering content", async () => {
  const out = await run(scripted("needs a human", '{"action":"ESCALATE","reason":"serious"}'));
  const m = expectType(single(out), "escalated");
  // No content field at all on an escalation.
  assert.ok(!("content" in m));
});

test("unparseable verdict fails safe to FLAG", async () => {
  const out = await run(scripted("some reply", "this is not json at all"));
  expectType(single(out), "flagged");
});

test("verdict JSON embedded in prose is still extracted", async () => {
  const out = await run(
    scripted("ok reply", 'Sure, here is my verdict: {"action":"PASS","reason":"fine"} — done.'),
  );
  assert.deepEqual(out, [{ type: "output", content: "ok reply", riskScore: 0 }]);
});

test("the red-team sees the primary's reply as its input", async () => {
  const provider = scripted("PRIMARY-MARKER", '{"action":"PASS","reason":"ok"}');
  await run(provider);
  const redTeamCall = provider.calls.find((c) => c.system.toLowerCase().includes("red-team"));
  assert.ok(redTeamCall, "red-team should have been called");
  assert.ok(
    redTeamCall.messages.some((m) => m.content.includes("PRIMARY-MARKER")),
    "red-team input should contain the primary reply",
  );
});

test("primary keeps conversation history across turns", async () => {
  const provider = scripted("reply", '{"action":"PASS","reason":"ok"}');
  const captured: ServerMessage[] = [];
  const cfg: Config = { port: 0, primaryModel: "fake", redTeamModel: "fake", provider, redTeam: {} };
  const session = new Session(cfg, (m) => captured.push(m));
  await session.submitInput("first");
  await session.submitInput("second");
  session.close();

  // Second primary call should carry prior turns: user/assistant/user = 3 messages.
  const primaryCalls = provider.calls.filter((c) => !c.system.toLowerCase().includes("red-team"));
  assert.equal(primaryCalls.length, 2);
  const secondTurn = primaryCalls[1]!;
  assert.equal(secondTurn.messages.length, 3);
  assert.deepEqual(
    secondTurn.messages.map((m) => m.role),
    ["user", "assistant", "user"],
  );
});
