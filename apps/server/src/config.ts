import { AnthropicProvider } from "./inference/anthropic.js";
import { OpenAICompatProvider } from "./inference/openai-compat.js";
import { BoundedProvider, Semaphore, type InferenceProvider } from "./inference/provider.js";

export interface Config {
  port: number;
  primaryModel: string;
  redTeamModel: string;
  provider: InferenceProvider;
}

export function loadConfig(): Config {
  const kind = process.env.INFERENCE_PROVIDER ?? "anthropic";
  const sem = new Semaphore(Number(process.env.MAX_CONCURRENCY ?? "16"));

  let base: InferenceProvider;
  let primaryModel: string;
  let redTeamModel: string;

  if (kind === "local") {
    const baseUrl = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
    primaryModel = process.env.PRIMARY_MODEL || "llama3.1";
    redTeamModel = process.env.RED_TEAM_MODEL || "llama3.1";
    base = new OpenAICompatProvider(baseUrl, primaryModel);
  } else {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required when INFERENCE_PROVIDER=anthropic");
    // Capable default for the primary; fast/cheap default for the evaluator.
    primaryModel = process.env.PRIMARY_MODEL || "claude-sonnet-4-6";
    redTeamModel = process.env.RED_TEAM_MODEL || "claude-haiku-4-5-20251001";
    base = new AnthropicProvider(apiKey, primaryModel);
  }

  return {
    port: Number(process.env.PORT ?? "8080"),
    primaryModel,
    redTeamModel,
    provider: new BoundedProvider(base, sem),
  };
}
