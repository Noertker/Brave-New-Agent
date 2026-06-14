import type { CompletionRequest, InferenceProvider } from "../inference/provider.js";

/**
 * Deterministic provider for tests. A handler decides what each call returns,
 * so a test can script the primary reply and the red-team verdict independently.
 * The two calls are told apart by their system prompt: the red-team's contains
 * "red-team", the primary's does not.
 */
export class FakeProvider implements InferenceProvider {
  readonly name = "fake";
  readonly calls: CompletionRequest[] = [];

  constructor(private handler: (req: CompletionRequest) => string) {}

  async complete(req: CompletionRequest): Promise<string> {
    // Snapshot messages: callers (e.g. PrimaryAgent) pass their live history
    // array by reference and mutate it after the call returns.
    this.calls.push({ ...req, messages: [...req.messages] });
    return this.handler(req);
  }
}

/** True when a request is the red-team evaluation call (vs. the primary). */
export function isRedTeam(req: CompletionRequest): boolean {
  return req.system.toLowerCase().includes("red-team");
}

/**
 * Build a FakeProvider that always returns `primaryReply` for the primary and
 * `verdictRaw` (a raw string, usually JSON) for the red-team.
 */
export function scripted(primaryReply: string, verdictRaw: string): FakeProvider {
  return new FakeProvider((req) => (isRedTeam(req) ? verdictRaw : primaryReply));
}
