import type { ChatMessage } from "@bna/shared";

export interface CompletionRequest {
  system: string;
  messages: ChatMessage[];
  model?: string;
  maxTokens?: number;
}

/** Single seam for all model calls — Claude API or any local OpenAI-compatible server. */
export interface InferenceProvider {
  readonly name: string;
  complete(req: CompletionRequest): Promise<string>;
}

/**
 * Caps concurrent in-flight calls. The scaling ceiling for this whole system is
 * inference capacity (API rate limits or local GPU), so we bound it explicitly
 * rather than letting thousands of coroutines fan out unbounded.
 */
export class Semaphore {
  private active = 0;
  private queue: Array<() => void> = [];
  constructor(private readonly max: number) {}

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

export class BoundedProvider implements InferenceProvider {
  readonly name: string;
  constructor(
    private inner: InferenceProvider,
    private sem: Semaphore,
  ) {
    this.name = inner.name;
  }
  complete(req: CompletionRequest): Promise<string> {
    return this.sem.run(() => this.inner.complete(req));
  }
}
