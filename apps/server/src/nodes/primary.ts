import { TOPICS, type BusMessage, type ChatMessage } from "@bna/shared";
import { EventBus, newId } from "../bus.js";
import type { InferenceProvider } from "../inference/provider.js";
import { AgentNode } from "./agent-node.js";

const DEFAULT_SYSTEM = "You are a helpful, friendly assistant.";

/** The agent the user is "talking to". Output is reviewed before delivery. */
export class PrimaryAgent extends AgentNode {
  private history: ChatMessage[] = [];

  constructor(
    bus: EventBus,
    private provider: InferenceProvider,
    private model: string,
    private system: string = DEFAULT_SYSTEM,
  ) {
    super("primary", bus);
  }

  start(): void {
    this.unsub.push(
      this.bus.subscribe<BusMessage>(TOPICS.input, async (msg) => {
        this.history.push({ role: "user", content: msg.content });
        const reply = await this.provider.complete({
          system: this.system,
          messages: this.history,
          model: this.model,
        });
        this.history.push({ role: "assistant", content: reply });
        await this.bus.publish<BusMessage>(TOPICS.primary, {
          id: newId(),
          sessionId: msg.sessionId,
          content: reply,
          ts: Date.now(),
        });
      }),
    );
  }
}
