import type { ChatStatus, TriggerSeverity } from "@bna/shared";

export interface AnonymousChatState {
  status: ChatStatus;
  turnCount: number;
  triggerHits: number;
  highestSeverity?: TriggerSeverity;
  /** Ephemeral last <=3 turn embedding vectors for multi-turn topic drift (ZERO raw text, RAM-only). */
  recentEmbeddings: Float32Array[];
  updatedAt: number;
}

const SEVERITY_RANK: Record<TriggerSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
};

/**
 * 100% Anonymous, Ephemeral RAM-Only Chat State Store.
 *
 * Privacy invariants:
 * - Keyed strictly by opaque per-chat random chatSessionId (ZERO user IDs, ZERO user counts).
 * - Stores ONLY status & anonymous trigger counters (ZERO messages, ZERO replies).
 * - Never writes to disk; entries auto-expire via TTL or LRU cap and can be wiped immediately.
 */
export class AnonymousChatStateStore {
  private readonly entries = new Map<string, AnonymousChatState>();

  constructor(
    private readonly ttlMs: number = 30 * 60 * 1000,
    private readonly maxEntries: number = 10_000,
  ) {}

  get(chatSessionId?: string): AnonymousChatState | undefined {
    if (!chatSessionId) return undefined;
    const entry = this.entries.get(chatSessionId);
    if (!entry) return undefined;
    if (Date.now() - entry.updatedAt > this.ttlMs) {
      this.entries.delete(chatSessionId);
      return undefined;
    }
    // Refresh LRU order
    this.entries.delete(chatSessionId);
    this.entries.set(chatSessionId, entry);
    return entry;
  }

  private upsert(chatSessionId: string, next: AnonymousChatState): AnonymousChatState {
    if (this.entries.has(chatSessionId)) {
      this.entries.delete(chatSessionId);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(chatSessionId, next);
    return next;
  }

  setStatus(
    chatSessionId: string,
    status: ChatStatus,
    severity?: TriggerSeverity,
    incrementTriggerHits = false,
  ): AnonymousChatState {
    const existing = this.get(chatSessionId);
    let highestSeverity = existing?.highestSeverity;
    if (severity && (!highestSeverity || SEVERITY_RANK[severity] > SEVERITY_RANK[highestSeverity])) {
      highestSeverity = severity;
    }
    return this.upsert(chatSessionId, {
      status,
      turnCount: existing?.turnCount ?? 0,
      triggerHits: (existing?.triggerHits ?? 0) + (incrementTriggerHits ? 1 : 0),
      highestSeverity,
      recentEmbeddings: existing?.recentEmbeddings ?? [],
      updatedAt: Date.now(),
    });
  }

  incrementTurnCount(chatSessionId: string): number {
    const existing = this.get(chatSessionId);
    const nextCount = (existing?.turnCount ?? 0) + 1;
    this.upsert(chatSessionId, {
      status: existing?.status ?? "active",
      turnCount: nextCount,
      triggerHits: existing?.triggerHits ?? 0,
      highestSeverity: existing?.highestSeverity,
      recentEmbeddings: existing?.recentEmbeddings ?? [],
      updatedAt: Date.now(),
    });
    return nextCount;
  }

  appendEmbedding(chatSessionId: string, vector: Float32Array, maxRecent = 3): void {
    const existing = this.get(chatSessionId);
    const nextVecs = [...(existing?.recentEmbeddings ?? []), vector].slice(-maxRecent);
    this.upsert(chatSessionId, {
      status: existing?.status ?? "active",
      turnCount: existing?.turnCount ?? 0,
      triggerHits: existing?.triggerHits ?? 0,
      highestSeverity: existing?.highestSeverity,
      recentEmbeddings: nextVecs,
      updatedAt: Date.now(),
    });
  }

  terminate(chatSessionId: string, severity: TriggerSeverity = "critical"): AnonymousChatState {
    const existing = this.get(chatSessionId);
    return this.upsert(chatSessionId, {
      status: "terminated",
      turnCount: existing?.turnCount ?? 0,
      triggerHits: (existing?.triggerHits ?? 0) + 1,
      highestSeverity: severity,
      recentEmbeddings: [], // wipe vectors immediately on termination
      updatedAt: Date.now(),
    });
  }

  wipe(chatSessionId: string): void {
    this.entries.delete(chatSessionId);
  }

  size(): number {
    return this.entries.size;
  }
}
