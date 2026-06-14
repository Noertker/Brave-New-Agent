import type { EventBus } from "../bus.js";

/**
 * Base for every participant in a session. A "node" is a subscriber on the
 * in-process bus — role is just configuration (which topics, which prompt,
 * which model). Same shape whether it's a coroutine here or, one day, a device
 * bridged over MQTT.
 */
export abstract class AgentNode {
  protected unsub: Array<() => void> = [];

  constructor(
    protected readonly id: string,
    protected readonly bus: EventBus,
  ) {}

  /** Wire up bus subscriptions. */
  abstract start(): void;

  stop(): void {
    for (const u of this.unsub) u();
    this.unsub = [];
  }
}
