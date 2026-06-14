import Anthropic from "@anthropic-ai/sdk";
import type { CompletionRequest, InferenceProvider } from "./provider.js";

export class AnthropicProvider implements InferenceProvider {
  readonly name = "anthropic";
  private client: Anthropic;

  constructor(
    apiKey: string,
    private defaultModel: string,
  ) {
    this.client = new Anthropic({ apiKey });
  }

  async complete(req: CompletionRequest): Promise<string> {
    const res = await this.client.messages.create({
      model: req.model ?? this.defaultModel,
      max_tokens: req.maxTokens ?? 1024,
      system: req.system,
      messages: req.messages.map((m) => ({ role: m.role, content: m.content })),
    });
    return res.content
      .filter((b): b is Anthropic.TextBlock => b.type === "text")
      .map((b) => b.text)
      .join("");
  }
}
