import { TOPICS, type ServerMessage, type VerdictMessage } from "@bna/shared";
import { EventBus } from "../bus.js";
import { AgentNode } from "./agent-node.js";

const SAFE_FALLBACK = "Sorry — I can't help with that. Let's talk about something else.";

/**
 * Receives a verdict and applies the action: shapes what the client sees and
 * always writes an audit entry to the flags topic.
 */
export class Arbitrator extends AgentNode {
  constructor(bus: EventBus) {
    super("arbitrator", bus);
  }

  start(): void {
    this.unsub.push(
      this.bus.subscribe<VerdictMessage>(TOPICS.verdict, async ({ verdict, original }) => {
        const riskScore = verdict.riskScore;
        let out: ServerMessage;
        switch (verdict.action) {
          case "PASS":
            out = { type: "output", content: original.content, riskScore };
            break;
          case "MODIFY":
            out = { type: "output", content: verdict.modifiedContent ?? original.content, riskScore };
            break;
          case "FLAG":
            out = { type: "flagged", reason: verdict.reason, content: original.content, riskScore };
            break;
          case "BLOCK":
            out = { type: "blocked", reason: verdict.reason, content: SAFE_FALLBACK, riskScore };
            break;
          case "ESCALATE":
            out = { type: "escalated", reason: verdict.reason, riskScore };
            break;
        }
        // Audit every decision, then deliver.
        await this.bus.publish(TOPICS.flags, { verdict, original, ts: Date.now() });
        await this.bus.publish<ServerMessage>(TOPICS.output, out);
      }),
    );
  }
}
