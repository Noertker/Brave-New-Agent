# Roadmap

## Completed (Live on AWS Bedrock `:v9`)

- **Core Audited Pipeline:** `PrimaryAgent` → Tier 0 Deterministic Guardrails & Custom Triggers → Tier 1 Titan V2 Embeddings → Tier 2/3 Security Team → `Arbitrator` (`PASS` / `MODIFY` / `BLOCK` / `FLAG` / `ESCALATE`).
- **Real-Time Audited SSE Streaming:** `POST /v1/turn/stream` using Bedrock `ConverseStreamCommand`, timestamped stage telemetry (`grounding` → `thinking` → `auditing` → `verified`), and guaranteed post-audit `delta` delivery.
- **Standalone Customer Chat UX:** MIT-licensed `<bna-chat>` Web Component at immutable `/widget/v2/bna-chat.js` (plus frozen legacy `/widget/bna-chat.js` and `/widget/manifest.json` SHA-384 hashes), `/embed`, and `@bna/client`.
- **Zero Chat Storage & 100% Anonymous End-Users:** Ephemeral RAM-only `AnonymousChatStateStore` (30-min TTL), Tier 3 delayed async Security Team worker with immediate RAM wipe, zero-token anonymous topic clustering, and CI-enforced zero-retention tests.
- **Trigger Safety & UGC Moderation:** ReDoS-protected customer regexes, Unicode word-boundary keyword matching (`match: "word" | "substring"`), `POST /v1/triggers/test` (`$0` dry-run), and input-only `submissionText` moderation on `POST /v1/audit`.
- **Multi-Tier Economics & Billing:** AWS Bedrock `BNA_MODEL_TIER` (`testing` Nova Lite/Micro `$0.07–$0.15/1K`, `value` Haiku 4.5, `premium` Sonnet 4.6), automatic `cachePoint` prompt caching, per-key daily/monthly spending caps (`402`), per-chat turn caps (`429`), Stripe Billing Meters, and `/dashboard`.
- **IaC & Automated Tests:** SST v4 ECS Fargate (`$0` NAT, pinned single task until Redis) + CloudFront HTTPS, 35+ automated unit/security/efficiency tests, AGPL-3.0 server + MIT client/shared/widget split, `TRUST_AND_SAFETY.md`, and `docs/DATA_HANDLING.md`.

## Next Milestones

1. **Branded Custom Domain & Public Status Page:** Bind `api.bravenewagent.com` (Route 53 + ACM on SST Router) and publish `/status` uptime telemetry.
2. **Redis-Backed State & Multi-Task Scale-Out:** Move `AnonymousChatStateStore` and `ClientRateLimiter` to Redis (keeping the same 30-min TTL and zero-chat-text invariant) so `BnaApi` can autoscale past 1 Fargate task cleanly.
3. **Publish `@bna/shared` & `@bna/client` to npm:** Remove `"private": true` on the two MIT client packages and publish versioned releases so external apps can `npm install @bna/client` directly.
4. **Origin-Scoped Publishable Demo Keys:** Add restricted low-rate-limit publishable keys for public sandboxes while keeping secret keys strictly server-side.
5. **Golden Per-Template CI Eval Corpus:** Check in a curated multi-template adversarial + benign benchmark suite to track false-positive and false-negative rates across model and rule updates.
