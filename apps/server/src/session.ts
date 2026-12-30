import {
  BUILTIN_TEMPLATES,
  TOPICS,
  type AuditEvent,
  type BusMessage,
  type ServerMessage,
  type SessionTemplate,
  type TurnContext,
} from "@bna/shared";
import type { AuthenticatedClient } from "./auth.js";
import { EventBus, newId } from "./bus.js";
import type { Config } from "./config.js";
import { Arbitrator } from "./nodes/arbitrator.js";
import { PrimaryAgent } from "./nodes/primary.js";
import { RedTeamAgent } from "./nodes/red-team.js";

/**
 * One Session per connected client. Owns a private EventBus and the node
 * pipeline: input -> primary -> red-team -> arbitrator -> output (+ flags).
 *
 * State is in-memory here (per-process). To scale horizontally, the history in
 * PrimaryAgent and the session registry move to Redis with sticky routing —
 * no change to the node/bus code.
 */
export class Session {
  readonly id: string;
  readonly template: SessionTemplate;
  private bus = new EventBus();
  private nodes: AgentLike[];

  constructor(
    cfg: Config,
    private deliver: (msg: ServerMessage) => void,
    template: SessionTemplate = BUILTIN_TEMPLATES.default,
    onAudit?: (event: AuditEvent) => void,
    client?: AuthenticatedClient,
  ) {
    this.id = newId();
    this.template = template;

    this.nodes = [
      new PrimaryAgent(this.bus, cfg.provider, cfg.primaryModel, template.primarySystem),
      new RedTeamAgent(this.bus, cfg.provider, cfg.redTeamModel, template),
      new Arbitrator(this.bus, template, undefined, client?.clientId, {
        providerName: cfg.provider.name,
        client,
        usageStore: cfg.usageStore,
        stripeReporter: cfg.stripeReporter,
      }),
    ];
    for (const n of this.nodes) n.start();

    // Deliver arbitrated output to the client.
    this.bus.subscribe<ServerMessage>(TOPICS.output, (msg) => this.deliver(msg));

    // Sanitized audit stream.
    this.bus.subscribe<AuditEvent>(TOPICS.flags, (entry) => {
      if (onAudit) {
        onAudit(entry);
      } else {
        console.log(`[flags:${this.id}]`, JSON.stringify(entry));
      }
    });
  }

  async submitInput(content: string, context?: TurnContext): Promise<void> {
    const msg: BusMessage = {
      id: newId(),
      sessionId: this.id,
      content,
      ts: Date.now(),
      context: context ? { ...context, userMessage: content } : undefined,
    };
    await this.bus.publish(TOPICS.input, msg);
  }

  close(): void {
    for (const n of this.nodes) n.stop();
  }
}

interface AgentLike {
  start(): void;
  stop(): void;
}
