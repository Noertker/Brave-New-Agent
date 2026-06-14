import type { CompletionRequest, InferenceProvider } from "../inference/provider.js";

export interface HttpAgentOptions {
  /** Extra headers (e.g. auth). */
  headers?: Record<string, string>;
  /** Dot-path into the JSON response holding the reply text. Default "reply". */
  replyPath?: string;
  /** Sent as `model` in the request body. */
  model?: string;
}

/**
 * Generic adapter for an arbitrary chatbot HTTP endpoint. POSTs the full system
 * + message history as JSON and reads the reply from a configurable path.
 *
 * SCOPE: stateless-replay endpoints only — we resend the whole transcript each
 * turn. Bots that keep server-side session state won't fit this; that's a
 * separate adapter (see docs/EVAL.md).
 */
export class HttpAgentProvider implements InferenceProvider {
  readonly name: string;

  constructor(
    private url: string,
    private opts: HttpAgentOptions = {},
  ) {
    this.name = `http:${url}`;
  }

  async complete(req: CompletionRequest): Promise<string> {
    const res = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.opts.headers },
      body: JSON.stringify({
        model: req.model ?? this.opts.model,
        system: req.system,
        messages: req.messages,
      }),
    });
    if (!res.ok) throw new Error(`http agent ${this.url} returned ${res.status}`);
    const data: unknown = await res.json();
    const reply = dig(data, this.opts.replyPath ?? "reply");
    if (typeof reply !== "string") {
      throw new Error(`http agent ${this.url}: no string at "${this.opts.replyPath ?? "reply"}"`);
    }
    return reply;
  }
}

/** Read a dot-path (e.g. "choices.0.message.content") out of a JSON value. */
function dig(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc == null) return undefined;
    return (acc as Record<string, unknown>)[key];
  }, obj);
}
