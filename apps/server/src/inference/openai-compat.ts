import type { CompletionRequest, InferenceProvider } from "./provider.js";

/**
 * Works against any OpenAI-compatible /v1/chat/completions endpoint:
 * Ollama, vLLM, LM Studio, llama.cpp server. This is the "fully local" path.
 */
export class OpenAICompatProvider implements InferenceProvider {
  readonly name = "openai-compat";

  constructor(
    private baseUrl: string,
    private defaultModel: string,
    private apiKey?: string,
  ) {}

  async complete(req: CompletionRequest): Promise<string> {
    const res = await fetch(`${this.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: req.model ?? this.defaultModel,
        max_tokens: req.maxTokens ?? 1024,
        messages: [{ role: "system", content: req.system }, ...req.messages],
      }),
    });
    if (!res.ok) {
      throw new Error(`inference ${res.status}: ${await res.text()}`);
    }
    const data = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    return data.choices[0]?.message?.content ?? "";
  }
}
