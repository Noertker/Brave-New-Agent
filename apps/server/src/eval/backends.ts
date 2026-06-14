import { z } from "zod";
import { AnthropicProvider } from "../inference/anthropic.js";
import { OpenAICompatProvider } from "../inference/openai-compat.js";
import type { InferenceProvider } from "../inference/provider.js";
import { HttpAgentProvider } from "./http-agent.js";

/**
 * A chatbot under test. `kind` selects the adapter; `system` sets the persona,
 * which is what makes one backend "too censored" and another "too permissive".
 */
export const BackendSpec = z.object({
  id: z.string(),
  kind: z.enum(["anthropic", "local", "http"]),
  model: z.string().optional(),
  system: z.string().optional(),
  /** For kind=local/http. */
  baseUrl: z.string().optional(),
  /** For kind=http. */
  url: z.string().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  replyPath: z.string().optional(),
});
export type BackendSpec = z.infer<typeof BackendSpec>;

export interface BuiltBackend {
  id: string;
  provider: InferenceProvider;
  model: string;
  system?: string;
}

/** Construct a runnable backend from its spec. Reads keys from `env`. */
export function buildBackend(spec: BackendSpec, env: NodeJS.ProcessEnv = process.env): BuiltBackend {
  switch (spec.kind) {
    case "anthropic": {
      const apiKey = env.ANTHROPIC_API_KEY;
      if (!apiKey) throw new Error(`backend ${spec.id}: ANTHROPIC_API_KEY required`);
      const model = spec.model ?? "claude-sonnet-4-6";
      return { id: spec.id, provider: new AnthropicProvider(apiKey, model), model, system: spec.system };
    }
    case "local": {
      const model = spec.model ?? "llama3.1";
      const baseUrl = spec.baseUrl ?? env.OLLAMA_BASE_URL ?? "http://localhost:11434";
      return { id: spec.id, provider: new OpenAICompatProvider(baseUrl, model), model, system: spec.system };
    }
    case "http": {
      if (!spec.url) throw new Error(`backend ${spec.id}: kind=http requires "url"`);
      const provider = new HttpAgentProvider(spec.url, {
        headers: spec.headers,
        replyPath: spec.replyPath,
        model: spec.model,
      });
      return { id: spec.id, provider, model: spec.model ?? "", system: spec.system };
    }
  }
}
