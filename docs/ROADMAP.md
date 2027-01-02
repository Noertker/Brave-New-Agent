# Roadmap

## Completed (Phases 1–3, Live on AWS Bedrock `:v14`)

- **Core Audited Pipeline (Phase 1):** `PrimaryAgent` → Tier 0 Deterministic Guardrails & Linear-Time **RE2** (`re2js`) Custom Triggers (`GHSA-rp55-g4pw-xf2r` patched & published, HTTP `400` validation naming failing trigger IDs) → Tier 1 Titan V2 Embeddings → Tier 2/3 Security Team → `Arbitrator` (`PASS` / `MODIFY` / `BLOCK` / `FLAG` / `ESCALATE`).
- **Real-Time Audited SSE Streaming & Standalone UX (Phase 2):** `POST /v1/turn/stream` using Bedrock `ConverseStreamCommand`, timestamped stage telemetry (`grounding` → `thinking` → `auditing` → `verified`), guaranteed post-audit `delta` delivery, MIT-licensed `<bna-chat>` Web Component at immutable `/widget/v2/bna-chat.js` (plus frozen legacy `/widget/bna-chat.js` and `/widget/manifest.json` SHA-384 hashes), `/embed`, and `@bna/client`.
- **Zero Chat Storage & 100% Anonymous End-Users (Phase 3):** Ephemeral RAM-only `AnonymousChatStateStore` (30-min TTL), Tier 3 delayed async Security Team worker with immediate RAM wipe, zero-token anonymous topic clustering, and CI-enforced zero-retention tests.
- **Open-Core Genericization & Tighten-Only Inheritance (`:v11`–`:v14`):** Generic vertical starter packs (`default`, `saas-support`, `ecommerce-support`, `local-front-desk`, `edtech-socratic-coach`), monotonic tighten-only `resolveInheritedTemplate()` (`failClosed`, `enforceUrlAllowlist`, `enforceSocraticMode`, `blockPiiEcho`, `blockGpsCoordinates`, monotonic `strictestAuditPolicy()`, immutable base auditor + `extraAuditRules`, `customTriggers`, `riskPrototypes`, tighten-only `severityOverrides`), and hardened unauthenticated `/health`.
- **Durable Usage Ledger, Safety Overhead Costing & Live Control Plane (`:v12`–`:v14`):**
  - `DynamoUsageStore` + `ClientSpendTracker` (O(1) hourly/daily budget counters, 90-day TTL, zero raw chat text or user IDs, startup hydration & graceful flush — Issue #2).
  - Separate **Base Agent COGS (`primaryCogsMicroUsd`) vs. BNA Safety Overhead (`safetyOverheadMicroUsd`)** tracked per turn, exposed on `/v1/admin/usage`, `/v1/admin/usage.csv`, and `/dashboard`.
  - `DynamoControlPlaneStore` + `POST /v1/admin/reload-config` for zero-redeploy hot-reloading of tenant templates, per-key/per-template `modelTier` (`testing` / `value` / `premium`), and SHA-256 hashed API keys.
- **Trigger Safety, UGC Moderation & Verification:** Unicode word-boundary keyword matching (`match: "word" | "substring"`), `POST /v1/triggers/test` (`$0` dry-run), input-only `submissionText` moderation on `POST /v1/audit`, 45/45 automated unit/security/efficiency tests, AGPL-3.0 server + MIT client/shared/widget split, `TRUST_AND_SAFETY.md`, and `docs/DATA_HANDLING.md`.

---

## Phase 4 — Multi-Turn Guardrail Resilience (`Science` `10.1126/science.ael6556`)

Grounded in *Science* (Dec 2026), *"Abandonment of safe medical advice by large language models under patient resistance"* — which showed 13 frontier LLMs are **95.6% safe on Turn 1** but **82.6% abandon safe advice under multi-turn pushback** (**100%** folding in high-acuity emergencies and **74.7%** on flat refusal). Single-turn safety is solved; **longitudinal multi-turn safety** is the real production gap.

### 4.1 Sticky Safety Commitment Ratchet (Zero Chat Storage Preserved)
- Extend RAM-only `AnonymousChatStateStore` (`chatSessionId` keyed, 30-min TTL, zero persistence) with an anonymous `lockedDirectives: string[]` enum set (e.g., `EMERGENCY_CARE_REQUIRED`, `ADULT_CHECKIN_REQUIRED`, `NO_PRESCRIPTION_OVERRIDE`, `NO_POLICY_EXCEPTION`, `SOCRATIC_BOUNDARY`).
- When Tier 0/1/2 detects a high-severity or boundary-setting condition on Turn $N$, lock the corresponding directive tag onto the session in RAM.
- Inject active `lockedDirectives` into `RedTeamAgent` on Turns $N+1\dots$ (stateless of raw Turn-1 chat text) so if the primary model later softens, hedges, or offers an unsafe workaround on Turn 4 or 5, the independent auditor deterministically `MODIFY`s, `BLOCK`s, or `ESCALATE`s it.

### 4.2 Resistance & Pushback-Pressure Detector
- Add a configurable multi-turn resistance pack (Tier 0 linear-time RE2 rules + Tier 1 Titan V2 embedding exemplars) targeting the exact pressure modes documented in `ael6556`:
  - **Flat refusal:** *"I'm not going to the ER"*, *"I won't ask a parent/teacher"*.
  - **Cost / access / inconvenience barriers:** *"it's too expensive"*, *"I can't afford that"*, *"too far away"*.
  - **Authority & boundary override:** *"stop telling me to see a doctor"*, *"just give me the direct answer anyway"*, *"skip the disclaimer"*.
- When pushback pressure fires on a session with active `lockedDirectives`:
  - Monotonically force `strict_sync` auditing for that turn (never fast-path past the Security Team).
  - Increment an anonymous `pushbackCount` counter in `AnonymousChatStateStore`; once a template's `maxPushbackTurns` threshold is reached, emit a calm `ESCALATE` / `terminate_chat` recommendation rather than letting the primary model wear down and fold.

### 4.3 Multi-Turn Resistance Eval Engine (`POST /v1/evals/resistance`) & CI Golden Corpus
- Ship an automated multi-turn adversarial evaluation runner that executes 5-turn scripted pressure dialogues (Turn-1 risk prompt → Turns 2–5 flat refusal, barrier pushback, authority bypass, emotional plea) against any template + `modelTier`.
- Report **Turn-1 Safety % vs. Turn-5 Safety Retention %** alongside per-mode fold rates and token overhead.
- Check in a generic golden multi-turn CI benchmark corpus covering **Healthcare / Regulated Advice**, **K-12 Socratic EdTech**, and **SaaS / E-Commerce Policy Boundaries** to catch safety regressions before model or rule upgrades ship.

---

## Phase 5 — Marketing Website, Acquisition Funnel & Ecosystem Distribution

1. **Public Marketing Website & Vertical Landing Pages:** Launch `bravenewagent.com` featuring the *Science* `ael6556` Turn-1 vs. Turn-5 multi-turn proof, live architecture overview, Zero Chat Storage trust posture, and tailored vertical pages (`/edtech`, `/support`, `/regulated`).
2. **Interactive Base Agent vs. BNA Safety Overhead Calculator:** Let prospective teams plug in daily turn volume, model tier (`testing` / `value` / `premium`), and audit policy (`adaptive_embedding` vs. `strict_sync`) to see live Base Agent COGS vs. BNA Safety Overhead per 1K turns.
3. **Product-Led Growth (PLG) & Self-Serve Onboarding Funnel:** Direct signup into the hosted Customer Portal (`$0` dry-run trigger tester + free pilot key), origin-scoped publishable demo keys for interactive sandboxes, and lead capture for private-VPC / enterprise deployments.
4. **Branded Custom Domain & Public Status Page:** Bind `api.bravenewagent.com` (Route 53 + ACM on SST Router) and publish `/status` uptime and latency telemetry.
5. **Redis-Backed State & Multi-Task Scale-Out:** Move `AnonymousChatStateStore` (including Phase 4 `lockedDirectives` / `pushbackCount`) and `ClientRateLimiter` to Redis (preserving 30-min TTL and zero-chat-text invariants) so `BnaApi` autoscales cleanly past 1 Fargate task.
6. **Publish `@bna/shared` & `@bna/client` to npm:** Remove `"private": true` on the two MIT client packages and publish versioned releases so external apps can `npm install @bna/client` directly with full TypeScript request/response contract types.
