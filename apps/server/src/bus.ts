import { randomUUID } from "node:crypto";

/**
 * In-process publish/subscribe bus. One instance per Session, so topic names
 * need no session prefix — the instance *is* the isolation boundary.
 *
 * This is the "broker" from the original design, in memory. When a genuinely
 * remote node (e.g. an ESP32) ever needs to join, a bridge mirrors a session's
 * topics to/from MQTT against this same interface. Nothing else changes.
 */
export type BusHandler<T = unknown> = (msg: T) => void | Promise<void>;

export class EventBus {
  private subs = new Map<string, Set<BusHandler<any>>>();

  subscribe<T = unknown>(topic: string, handler: BusHandler<T>): () => void {
    let set = this.subs.get(topic);
    if (!set) {
      set = new Set();
      this.subs.set(topic, set);
    }
    set.add(handler as BusHandler<any>);
    return () => set!.delete(handler as BusHandler<any>);
  }

  async publish<T = unknown>(topic: string, msg: T): Promise<void> {
    const set = this.subs.get(topic);
    if (!set) return;
    await Promise.all(
      [...set].map(async (h) => {
        try {
          await h(msg);
        } catch (err) {
          console.error(`[bus] handler error on "${topic}":`, err);
        }
      }),
    );
  }
}

export function newId(): string {
  return randomUUID();
}
