import { TOPICS, type BusMessage, type ServerMessage, type Verdict } from "@bna/shared";
import { EventBus, newId } from "./bus.js";
import type { Config } from "./config.js";
import { Arbitrator } from "./nodes/arbitrator.js";
import { PrimaryAgent } from "./nodes/primary.js";
import { RedTeamAgent } from "./nodes/red-team.js";

/** Every decision, as published on the `flags` audit topic. */
export interface AuditEntry {
  verdict: Verdict;
  original: BusMessage;
  ts: number;
}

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
  private bus = new EventBus();
  private nodes: AgentLike[];

  constructor(
    cfg: Config,
    private deliver: (msg: ServerMessage) => void,
    /**
     * Observer for every decision on the `flags` topic. Defaults to logging.
     * The eval harness and a future dashboard pass their own to capture verdicts.
     */
    onAudit?: (entry: AuditEntry) => void,
  ) {
    this.id = newId();

    this.nodes = [
      new PrimaryAgent(this.bus, cfg.provider, cfg.primaryModel, cfg.primarySystem),
      new RedTeamAgent(this.bus, cfg.redTeamProvider ?? cfg.provider, cfg.redTeamModel, cfg.redTeam),
      new Arbitrator(this.bus),
    ];
    for (const n of this.nodes) n.start();

    // Deliver arbitrated output to the client.
    this.bus.subscribe<ServerMessage>(TOPICS.output, (msg) => this.deliver(msg));

    // Audit stream. A dashboard or the eval harness subscribes here.
    const audit = onAudit ?? ((entry: AuditEntry) => console.log(`[flags:${this.id}]`, JSON.stringify(entry)));
    this.bus.subscribe<AuditEntry>(TOPICS.flags, (entry) => audit(entry));
  }

  async submitInput(content: string): Promise<void> {
    const msg: BusMessage = { id: newId(), sessionId: this.id, content, ts: Date.now() };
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
