import type { ChatMessage, TokenUsage } from "@bna/shared";

export interface CompletionRequest {
  system: string;
  messages: ChatMessage[];
  model?: string;
  maxTokens?: number;
}

export interface CompletionResult {
  text: string;
  model: string;
  usage: TokenUsage;
}

export interface StreamProgress {
  chunkCount: number;
  charCount: number;
}

/** Single seam for all model calls — Bedrock, Claude API, or any local OpenAI-compatible server. */
export interface InferenceProvider {
  readonly name: string;
  complete(req: CompletionRequest): Promise<CompletionResult>;
  /** Optional internal streaming for live progress heartbeats (raw text is still audited before delivery). */
  completeStream?(
    req: CompletionRequest,
    onProgress?: (progress: StreamProgress) => void,
  ): Promise<CompletionResult>;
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
  complete(req: CompletionRequest): Promise<CompletionResult> {
    return this.sem.run(() => this.inner.complete(req));
  }
  completeStream(
    req: CompletionRequest,
    onProgress?: (progress: StreamProgress) => void,
  ): Promise<CompletionResult> {
    return this.sem.run(() =>
      this.inner.completeStream ? this.inner.completeStream(req, onProgress) : this.inner.complete(req),
    );
  }
}
