# Brave New Agent

> Open-source **real-time Trust & Safety agents at scale** (`Primary → Tier 0 Triggers → Tier 1 Titan V2 Embeddings → Tier 2/3 Security Team → Arbitrator`) with **Zero Chat Storage** and **100% Anonymous End-Users**.

## Start Here

1. **[README.md](README.md)** — quickstart, endpoints, licensing (AGPL-3.0 server + MIT client/shared/widget).
2. **[TRUST_AND_SAFETY.md](TRUST_AND_SAFETY.md)** — IEEE CertifAIEd, OWASP LLM Top 10 & COPPA mapping.
3. **[docs/DATA_HANDLING.md](docs/DATA_HANDLING.md)** — model providers (`us-east-1`), exact retention schedule, zero-retention guarantees.
4. **[docs/DECISIONS.md](docs/DECISIONS.md)** & **[docs/ROADMAP.md](docs/ROADMAP.md)** — architecture rationale and current status.

## Structure

```
apps/server/                     Fastify v5 server (AGPL-3.0-only)
  src/
    app.ts                       HTTP/SSE/WS routes, CORS, auth, rate/budget/turn caps
    pipeline.ts                  runTurn (full) + runAudit (reply or UGC submissionText)
    triggers.ts                  <1ms ReDoS-safe regex + word-boundary keyword + built-in triggers
    guardrails.ts                Deterministic URL allowlist, canary, secret & PII echo blockers
    chat-state.ts                Anonymous ephemeral RAM-only chatSessionId store (30-min TTL)
    async-reviewer.ts            Tier 3 delayed async Security Team worker (Semaphore(2), RAM wipe)
    config.ts                    Env -> Config, BNA_MODEL_TIER (testing | value | premium)
    auth.ts                      Constant-time scoped Bearer keys & per-client rate limiter
    widget.ts                    Frozen v1 /widget/bna-chat.js (MIT) & /embed studio
    widget-v2.ts                 Immutable /widget/v2/bna-chat.js (MIT) + /widget/manifest.json SHA-384
    dashboard.ts                 Admin /dashboard UI (COGS, margin, Stripe, Trigger Telemetry)
    playground.ts                Interactive /playground guardrail tester
    nodes/                       PrimaryAgent (bounded history), RedTeamAgent (cache-ordered), Arbitrator
    router/
      embedding-router.ts        Tier 1 Titan V2 scope (user vs reply), risk & drift router + Top-K=3
      topic-clusters.ts          Zero-token online anonymous topic clusterer (RAM-only)
    inference/                   Bedrock (Converse/ConverseStream + cachePoint), Titan V2, Anthropic, Ollama
    billing/                     pricing.ts (cache 0.10x/1.25x + Titan V2), store.ts (JSONL), stripe.ts
packages/shared/                 MIT-licensed Zod contracts & built-in templates (@bna/shared)
packages/client/                 MIT-licensed framework-agnostic SSE client (@bna/client)
sst.config.ts                    SST v4 AWS ECS Fargate ($0 NAT, pinned 1 task until Redis) + CloudFront
```

## Commands

```bash
pnpm install --frozen-lockfile
pnpm --filter @bna/shared typecheck && pnpm --filter @bna/server typecheck
pnpm test
pnpm dev                                       # http://localhost:8080
INFERENCE_PROVIDER=local pnpm dev              # Ollama locally
```

## Key Invariants

- **Zero Chat Storage & 100% Anonymous End-Users:** Never persist `userMessage`, `finalReply`, or user IDs to disk or logs.
- **No Unverified Streaming:** `POST /v1/turn/stream` emits ONLY `stage` events during inference/audit; `delta` chunks stream strictly AFTER `Arbitrator` finalizes `finalReply`.
- **Single-Task Scaling Until Redis:** `sst.config.ts` pins `BnaApi` to `min: 1, max: 1` because `AnonymousChatStateStore` and `ClientRateLimiter` live in process RAM.
- **Frozen Widget v1 SRI Hash:** Never modify `apps/server/src/widget.ts` (`renderChatWidgetJs`) — put widget changes in new immutable versioned paths (`/widget/v2/...`, `/widget/v3/...`).
