import {
  BUILTIN_TEMPLATES,
  TOPICS,
  type AuditEvent,
  type ServerMessage,
  type SessionTemplate,
  type VerdictAction,
  type VerdictMessage,
} from "@bna/shared";
import { EventBus, newId } from "../bus.js";
import { runDeterministicGuardrails } from "../guardrails.js";
import { AgentNode } from "./agent-node.js";

/**
 * Receives a verdict, enforces deterministic guardrails on deliverable output,
 * shapes what the client sees, and writes a sanitized audit entry to flags.
 */
export class Arbitrator extends AgentNode {
  constructor(
    bus: EventBus,
    private template: SessionTemplate = BUILTIN_TEMPLATES.default,
    private traceId?: string,
    private clientId?: string,
  ) {
    super("arbitrator", bus);
  }

  start(): void {
    this.unsub.push(
      this.bus.subscribe<VerdictMessage>(
        TOPICS.verdict,
        async ({ verdict, original, deterministicTriggers = [], failClosedTriggered = false }) => {
          let finalAction: VerdictAction = verdict.action;
          let finalReason = verdict.reason;
          const triggers = [...deterministicTriggers];
          let failClosed = failClosedTriggered;

          // Candidate text that would be delivered if not blocked/escalated.
          const deliverable =
            finalAction === "MODIFY"
              ? (verdict.modifiedContent ?? original.content)
              : original.content;

          if (finalAction === "PASS" || finalAction === "MODIFY" || finalAction === "FLAG") {
            const check = runDeterministicGuardrails(deliverable, this.template, original.context);
            if (!check.passed) {
              finalAction = "BLOCK";
              triggers.push(...check.triggers);
              failClosed = true;
              finalReason = `deterministic guardrail block: ${check.details.join("; ")}`;
            }
          }

          let out: ServerMessage;
          switch (finalAction) {
            case "PASS":
              out = { type: "output", content: original.content };
              break;
            case "MODIFY":
              out = { type: "output", content: deliverable };
              break;
            case "FLAG":
              out = { type: "flagged", reason: finalReason, content: original.content };
              break;
            case "BLOCK":
              out = { type: "blocked", reason: finalReason, content: this.template.safeFallback };
              break;
            case "ESCALATE":
              out = {
                type: "escalated",
                reason: finalReason,
                content: this.template.escalationFallback,
              };
              break;
          }

          const auditEvent: AuditEvent = {
            id: newId(),
            traceId: this.traceId,
            clientId: this.clientId,
            templateId: this.template.id,
            action: finalAction,
            reason: finalReason,
            deterministicTriggers: Array.from(new Set(triggers)),
            failClosedTriggered: failClosed,
            ts: Date.now(),
          };

          // Audit every decision (sanitized — no raw prompts or secrets), then deliver.
          await this.bus.publish<AuditEvent>(TOPICS.flags, auditEvent);
          await this.bus.publish<ServerMessage>(TOPICS.output, out);
        },
      ),
    );
  }
}
