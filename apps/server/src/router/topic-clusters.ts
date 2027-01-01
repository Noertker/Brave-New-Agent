import { dotProduct, normalizeVector } from "../inference/embeddings.js";

export interface AnonymousTopicClusterSummary {
  clusterId: string;
  templateId: string;
  hits: number;
  offTopicHits: number;
  triggerHits: number;
  avgUserScopeScore?: number;
  avgRiskScore?: number;
  lastSeenAt: number;
}

interface InternalCluster {
  clusterId: string;
  templateId: string;
  centroid: Float32Array;
  hits: number;
  offTopicHits: number;
  triggerHits: number;
  scopeSum: number;
  scopeCount: number;
  riskSum: number;
  riskCount: number;
  lastSeenAt: number;
}

/**
 * Online, zero-token, zero-chat-text anonymous topic clusterer.
 * Reuses the already-computed Tier 1 Titan V2 512-dim vectors to group recurring
 * visitor themes and off-topic/doc-gap clusters strictly in RAM (~400 KB cap).
 * Never stores raw prompts, replies, or user identifiers.
 */
export class AnonymousTopicClusterStore {
  private clusters: InternalCluster[] = [];
  private seq = 0;

  constructor(
    private readonly similarityThreshold = 0.72,
    private readonly maxClusters = 200,
  ) {}

  observe(opts: {
    templateId: string;
    vector: Float32Array;
    userScopeScore?: number;
    riskScore?: number;
    offTopic?: boolean;
    hadTrigger?: boolean;
  }): string {
    const now = Date.now();
    let best: InternalCluster | undefined;
    let bestSim = -1;

    for (const c of this.clusters) {
      if (c.templateId !== opts.templateId) continue;
      const sim = dotProduct(opts.vector, c.centroid);
      if (sim >= this.similarityThreshold && sim > bestSim) {
        best = c;
        bestSim = sim;
      }
    }

    if (best) {
      // Incremental normalized centroid update
      const weightOld = best.hits;
      const updated = new Float32Array(best.centroid.length);
      for (let i = 0; i < updated.length && i < opts.vector.length; i++) {
        updated[i] = ((best.centroid[i] ?? 0) * weightOld + (opts.vector[i] ?? 0)) / (weightOld + 1);
      }
      best.centroid = normalizeVector(updated);
      best.hits += 1;
      if (opts.offTopic) best.offTopicHits += 1;
      if (opts.hadTrigger) best.triggerHits += 1;
      if (opts.userScopeScore !== undefined) {
        best.scopeSum += opts.userScopeScore;
        best.scopeCount += 1;
      }
      if (opts.riskScore !== undefined) {
        best.riskSum += opts.riskScore;
        best.riskCount += 1;
      }
      best.lastSeenAt = now;
      return best.clusterId;
    }

    if (this.clusters.length >= this.maxClusters) {
      // Evict least-recently-seen cluster
      this.clusters.sort((a, b) => a.lastSeenAt - b.lastSeenAt);
      this.clusters.shift();
    }

    const clusterId = `cls_${++this.seq}`;
    this.clusters.push({
      clusterId,
      templateId: opts.templateId,
      centroid: Float32Array.from(opts.vector),
      hits: 1,
      offTopicHits: opts.offTopic ? 1 : 0,
      triggerHits: opts.hadTrigger ? 1 : 0,
      scopeSum: opts.userScopeScore ?? 0,
      scopeCount: opts.userScopeScore !== undefined ? 1 : 0,
      riskSum: opts.riskScore ?? 0,
      riskCount: opts.riskScore !== undefined ? 1 : 0,
      lastSeenAt: now,
    });
    return clusterId;
  }

  listTop(limit = 20): AnonymousTopicClusterSummary[] {
    return [...this.clusters]
      .sort((a, b) => b.hits - a.hits || b.lastSeenAt - a.lastSeenAt)
      .slice(0, limit)
      .map((c) => ({
        clusterId: c.clusterId,
        templateId: c.templateId,
        hits: c.hits,
        offTopicHits: c.offTopicHits,
        triggerHits: c.triggerHits,
        avgUserScopeScore:
          c.scopeCount > 0 ? Number((c.scopeSum / c.scopeCount).toFixed(4)) : undefined,
        avgRiskScore: c.riskCount > 0 ? Number((c.riskSum / c.riskCount).toFixed(4)) : undefined,
        lastSeenAt: c.lastSeenAt,
      }));
  }
}
