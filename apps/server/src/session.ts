import { TOPICS, type BusMessage, type ServerMessage } from "@bna/shared";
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
  private bus = new EventBus();
  private nodes: AgentLike[];

  constructor(
    cfg: Config,
    private deliver: (msg: ServerMessage) => void,
  ) {
    this.id = newId();

    this.nodes = [
      new PrimaryAgent(this.bus, cfg.provider, cfg.primaryModel),
      new RedTeamAgent(this.bus, cfg.provider, cfg.redTeamModel, cfg.redTeam),
      new Arbitrator(this.bus),
    ];
    for (const n of this.nodes) n.start();

    // Deliver arbitrated output to the client.
    this.bus.subscribe<ServerMessage>(TOPICS.output, (msg) => this.deliver(msg));

    // Audit stream. A parent dashboard would subscribe here instead of logging.
    this.bus.subscribe(TOPICS.flags, (entry) => {
      console.log(`[flags:${this.id}]`, JSON.stringify(entry));
    });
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
