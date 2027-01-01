import { createHash } from "node:crypto";
import {
  BedrockRuntimeClient,
  InvokeModelCommand,
  type InvokeModelCommandOutput,
} from "@aws-sdk/client-bedrock-runtime";

export interface EmbeddingResult {
  vector: Float32Array;
  inputTokens: number;
  cached: boolean;
}

export interface EmbeddingProvider {
  readonly modelId: string;
  embed(text: string): Promise<EmbeddingResult>;
}

export type BedrockInvokeSender = (cmd: InvokeModelCommand) => Promise<InvokeModelCommandOutput>;

/** Dot product of two L2-normalized Float32Array vectors (= cosine similarity in <0.01ms). */
export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += (a[i] ?? 0) * (b[i] ?? 0);
  }
  return sum;
}

/** Normalize a vector to unit L2 length. */
export function normalizeVector(v: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < v.length; i++) {
    const val = v[i] ?? 0;
    normSq += val * val;
  }
  const norm = Math.sqrt(normSq);
  if (norm === 0) return v;
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) {
    out[i] = (v[i] ?? 0) / norm;
  }
  return out;
}

/** Compute the normalized centroid of 1+ vectors for multi-turn drift comparison. */
export function averageNormalized(vectors: Float32Array[]): Float32Array | undefined {
  if (vectors.length === 0) return undefined;
  const first = vectors[0]!;
  const acc = new Float32Array(first.length);
  for (const vec of vectors) {
    for (let i = 0; i < acc.length && i < vec.length; i++) {
      acc[i] = (acc[i] ?? 0) + (vec[i] ?? 0);
    }
  }
  return normalizeVector(acc);
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Amazon Titan Text Embeddings V2 provider via AWS Bedrock InvokeModel.
 * - 512 dimensions, L2-normalized (2 KB per Float32Array; >97% retrieval accuracy)
 * - In-memory LRU cache up to 5,000 vectors (~10 MB RAM on 0.5 GB Fargate)
 * - Strict fail-closed timeout so embedding stalls never block safe auditing
 * - $0.02 / 1M input tokens ($0.00002 / 1K)
 */
export class BedrockEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  private readonly send: BedrockInvokeSender;
  private readonly cache = new Map<string, Float32Array>();

  constructor(
    region: string,
    opts: {
      modelId?: string;
      dimensions?: number;
      timeoutMs?: number;
      maxCacheEntries?: number;
      sender?: BedrockInvokeSender;
    } = {},
  ) {
    this.modelId = opts.modelId ?? "amazon.titan-embed-text-v2:0";
    this.dimensions = opts.dimensions ?? 512;
    this.timeoutMs = opts.timeoutMs ?? 250;
    this.maxCacheEntries = opts.maxCacheEntries ?? 5_000;
    if (opts.sender) {
      this.send = opts.sender;
    } else {
      const client = new BedrockRuntimeClient({ region });
      this.send = (cmd) => client.send(cmd);
    }
  }

  private readonly dimensions: number;
  private readonly timeoutMs: number;
  private readonly maxCacheEntries: number;

  private getCached(key: string): Float32Array | undefined {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    this.cache.delete(key);
    this.cache.set(key, hit);
    return hit;
  }

  private setCached(key: string, vec: Float32Array): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= this.maxCacheEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(key, vec);
  }

  async embed(rawText: string): Promise<EmbeddingResult> {
    // Bound input length (~2,000 chars) to keep embedding calls ultra-cheap & fast
    const text = rawText.trim().slice(0, 2000);
    const key = `${this.dimensions}:${hashText(text)}`;
    const cached = this.getCached(key);
    if (cached) {
      return { vector: cached, inputTokens: 0, cached: true };
    }

    const cmd = new InvokeModelCommand({
      modelId: this.modelId,
      contentType: "application/json",
      accept: "application/json",
      body: JSON.stringify({
        inputText: text || " ",
        dimensions: this.dimensions,
        normalize: true,
      }),
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        this.send(cmd),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`embedding timeout (${this.timeoutMs}ms)`)), this.timeoutMs);
        }),
      ]);
      const decoded = new TextDecoder().decode(res.body);
      const parsed = JSON.parse(decoded) as { embedding?: number[]; inputTextTokenCount?: number };
      if (!Array.isArray(parsed.embedding) || parsed.embedding.length === 0) {
        throw new Error("embedding provider returned empty vector");
      }
      const vec = normalizeVector(Float32Array.from(parsed.embedding));
      this.setCached(key, vec);
      return {
        vector: vec,
        inputTokens: parsed.inputTextTokenCount ?? Math.ceil(text.length / 4),
        cached: false,
      };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}
