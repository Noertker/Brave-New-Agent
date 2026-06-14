import assert from "node:assert/strict";
import { test } from "node:test";
import { EventBus } from "../bus.js";

test("publish fans out to every subscriber of a topic", async () => {
  const bus = new EventBus();
  const seen: string[] = [];
  bus.subscribe<string>("t", (m) => void seen.push(`a:${m}`));
  bus.subscribe<string>("t", (m) => void seen.push(`b:${m}`));
  await bus.publish("t", "x");
  assert.deepEqual(seen.sort(), ["a:x", "b:x"]);
});

test("publish to a topic with no subscribers is a no-op", async () => {
  const bus = new EventBus();
  await assert.doesNotReject(bus.publish("empty", 1));
});

test("unsubscribe stops delivery", async () => {
  const bus = new EventBus();
  const seen: number[] = [];
  const off = bus.subscribe<number>("t", (m) => void seen.push(m));
  await bus.publish("t", 1);
  off();
  await bus.publish("t", 2);
  assert.deepEqual(seen, [1]);
});

test("one handler throwing does not stop other handlers", async () => {
  const bus = new EventBus();
  const seen: string[] = [];
  bus.subscribe("t", () => {
    throw new Error("boom");
  });
  bus.subscribe<string>("t", (m) => void seen.push(m));
  await assert.doesNotReject(bus.publish("t", "still-delivered"));
  assert.deepEqual(seen, ["still-delivered"]);
});

test("publish awaits async handlers before resolving", async () => {
  const bus = new EventBus();
  let done = false;
  bus.subscribe("t", async () => {
    await new Promise((r) => setTimeout(r, 5));
    done = true;
  });
  await bus.publish("t", null);
  assert.equal(done, true);
});
