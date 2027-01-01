# Brave New Agent (BNA)

**Brave New Agent is an open-source tool that runs real-time Trust & Safety agents at scale for organizations.**

Independent Trust & Safety agents monitor conversations and verify that model outputs adhere to your organization's strict protocols and procedures — **reducing hallucinations, enforcing accuracy, and preventing off-policy responses** before a single token reaches the end-user — all with **Zero Chat Storage** and **100% Anonymous End-Users**.

```
Customer App / <bna-chat>
   │  (anonymous chatSessionId, org protocols, custom triggers)
   ▼
Primary Agent ──▶ Tier 0 Guardrails & Custom Triggers (<1ms, $0)
                       │
                       ├── Critical Trigger / Hard Block ──────▶ Arbitrator (BLOCK/ESCALATE, $0 LLM audit)
                       ├── Tier 1 Titan V2 Embeddings (~25ms) ─▶ Green Fast-Pass (0 Security Team tokens)
                       └── Triggered / Out-of-Scope / strict ──▶ Security Team Agent ──▶ Arbitrator
                                                                                            │
                                                                     ┌──────────────────────┴───────────────────────┐
                                                                     ▼                                              ▼
                                                       Verified Reply / SSE Stream                     Anonymous Trigger Telemetry
                                                    + chatStatus / shouldTerminate / alert            (ZERO chat text, ZERO user IDs)
```

## Why Organizations Use Brave New Agent

- **Strict Protocol & Procedure Adherence:** Define your organization's approved excerpts, capability facts, allowed URLs, policy rules, and custom **Triggers** (`low` / `medium` / `high` / `critical`) so AI agents never hallucinate unauthorized refunds, unannounced roadmaps, off-topic advice, or unverified links.
- **Zero Chat Storage & 100% Anonymous End-Users:** BNA never stores user prompts, replies, or user IDs to disk, databases, or logs. Per-chat flow control (`active` → `monitoring` → `paused_for_review` → `terminated`) lives strictly in ephemeral RAM keyed by a random `chatSessionId`. When a chat should terminate (`shouldTerminate: true`), BNA passes a sanitized `alert` back to your app, which owns user identity and enforcement.
- **Real-Time Scale at Low Cost:** Cascading **Tier 0 static triggers (`<1 ms`, `$0`) → Tier 1 Amazon Titan V2 embeddings (`~25–120 ms`, `$0.003/1K`) → Selective Security Team LLM** plus automatic Bedrock Prompt Caching (`cachePoint`) and Top-K excerpt retrieval cut token COGS by 50–80%+ — running from **`$0.07–$0.15 / 1,000 turns`** on AWS Bedrock Nova (`BNA_MODEL_TIER=testing`) up to Claude Haiku 4.5 (`value`) and Sonnet 4.6 (`premium`).
- **Audited SSE Streaming (`POST /v1/turn/stream`):** Streams live timestamped stage telemetry (`grounding` → `thinking` → `auditing` → `verified`) and verified text chunks over SSE — guaranteeing unverified or unsafe tokens never flash on screen.
- **Standalone Customer Chat UX (`<bna-chat>`):** MIT-licensed, zero-dependency Shadow-DOM Web Component served at `/widget/bna-chat.js` (and previewable at `/embed`) with expandable thinking timelines, timestamps, starter chips, light/dark themes, and automatic termination handling.
- **Built-in COGS, Margin & Anonymous Trigger Dashboard:** Tracks exact per-client token COGS (including `0.10×` cache reads / `1.25×` cache writes & Titan V2 embeddings), billable margin, Stripe Billing Meters, and anonymous Trigger Telemetry at `/dashboard`.

## Quickstart

```bash
pnpm install
cp .env.example .env          # set INFERENCE_PROVIDER=anthropic + ANTHROPIC_API_KEY, or bedrock
pnpm dev                      # starts server on http://localhost:8080
```

Run locally with Ollama (no cloud API key required):

```bash
INFERENCE_PROVIDER=local pnpm dev
```

Run typecheck & test suite:

```bash
pnpm --filter @bna/shared typecheck && pnpm --filter @bna/server typecheck && pnpm test
```

## Endpoints

| Route | Auth | Purpose |
| :--- | :---: | :--- |
| `GET /health` | Public | Health check, provider, and available templates |
| `POST /v1/turn` | Client Bearer | Full audited turn (`Primary → Triggers → Security Team → Arbitrator`) |
| `POST /v1/turn/stream` | Client Bearer | SSE streaming turn with live stage telemetry, verified deltas & timestamps |
| `POST /v1/audit` | Client Bearer | Audit-only sidecar (`candidateReply` or input-only UGC `submissionText`) |
| `POST /v1/triggers/test` | Client Bearer | Dry-run trigger & guardrail tester across up to 100 samples (`$0` LLM cost) |
| `GET /v1/schema` | Public | Live request/response contract summary (`400 invalid_request` JSON details) |
| `GET /v1/templates` | Client Bearer | List templates permitted for the client key |
| `GET /widget/v2/bna-chat.js` | Public (MIT) | Immutable versioned `<bna-chat>` Web Component (`heading`, `lock-on-terminate`, `escalate-text`, `hide-footer`) |
| `GET /widget/manifest.json` | Public (MIT) | Published SHA-384 Subresource Integrity hashes for all widget versions |
| `GET /widget/bna-chat.js` | Public (MIT) | Legacy v1 widget URL (byte-frozen for existing SRI pins) |
| `GET /embed` | Public | Interactive customer UX preview & embed snippet generator |
| `GET /playground` | Public UI | Real-time guardrail & poisoned-output tester |
| `GET /dashboard` | Admin Key UI | Usage, Bedrock COGS, Stripe meters & anonymous Trigger Telemetry |
| `GET /v1/admin/triggers` | Admin Bearer | Anonymous trigger counts, topic clusters & zero-retention status JSON |

> **Security Note for Integrators:**
> - **Proxy-First:** Always keep `BNA_API_KEY` on your backend server (`api-key` on `<bna-chat>` is for local/internal demos only). Your proxy should build `templateId` and `context` server-side and strip `usage`, `auditEvent`, and `alert.triggers` from the final `done` frame before forwarding to end-user browsers.
> - **Per-Chat Termination:** Because BNA is 100% anonymous, `shouldTerminate: true` ends only that random `chatSessionId`. Account-level pauses or bans must be enforced server-side in your application.
> - **Validation Errors:** Invalid payloads return plain JSON `400 { error: "invalid_request", details: [...] }` before any SSE stream begins.
> - **Single-Task Pin:** Default `sst.config.ts` pins ECS to `min: 1, max: 1` while `AnonymousChatStateStore` and rate limits live in process RAM (until Redis scale-out lands).

## Built-in Templates

### Built-In Vertical Starter Packs & Private Custom Templates

Brand-free starter templates included out of the box:

- `edtech-socratic-coach` — Kid-safe Socratic learning coach with strict scope, PII, and child-safety guardrails
- `saas-support` — Grounded B2B SaaS support preventing roadmap hallucinations & unavailable capability claims
- `ecommerce-support` — Storefront assistant preventing unauthorized promo codes, refunds, and medical claims
- `local-front-desk` — Multi-location service front desk preventing clinical/legal advice and PII echoes

**Private Tenant Templates (`BNA_CUSTOM_TEMPLATES`):** Operators and SaaS deployments can inject customer-specific personas, checklists, fallback messages, and risk prototypes privately via the `BNA_CUSTOM_TEMPLATES` JSON env var (or SST `BnaCustomTemplates` secret). Custom templates can set `extendsTemplateId` (e.g. `"edtech-socratic-coach"`) to inherit Tier 0 triggers and Tier 1 embedding risk prototypes, stay hidden from unauthenticated `/health`, and remain scoped strictly to each tenant's API key.
- `default` — General-purpose audited assistant

## Monorepo Structure & Licensing

Brave New Agent uses a **hybrid open-source license** so commercial applications can embed the client SDK and widget with zero legal friction while keeping the core safety engine open under AGPL-3.0:

| Package / Path | License | Notes |
| :--- | :---: | :--- |
| `apps/server` *(core engine)* | **AGPL-3.0-only** | Open-source self-hostable engine; Commercial License available for private proprietary forks |
| `packages/client` (`@bna/client`) | **MIT** | Framework-agnostic TypeScript SSE client (`streamBnaTurn`) |
| `packages/shared` (`@bna/shared`) | **MIT** | Shared Zod contracts, schemas, and templates |
| `/widget/bna-chat.js` (`<bna-chat>`) | **MIT** | Drop-in standalone Shadow-DOM streaming chat widget |

See [LICENSE](LICENSE) and [SECURITY.md](SECURITY.md) for full licensing and zero-retention privacy details.

## Documentation

- [TRUST_AND_SAFETY.md](TRUST_AND_SAFETY.md) — Verifiable alignment with IEEE CertifAIEd, OWASP LLM Top 10 & COPPA
- [docs/DATA_HANDLING.md](docs/DATA_HANDLING.md) — Providers, AWS `us-east-1` processing region, retention & COPPA/FERPA summary
- [SECURITY.md](SECURITY.md) — Zero Chat Storage & Anonymous End-User privacy model
- [docs/AWS_BEDROCK_DEPLOY.md](docs/AWS_BEDROCK_DEPLOY.md) — Deploying on AWS Bedrock + ECS Fargate via SST v4 (`$0` NAT Gateway)
- [docs/BENCHMARK_REPORT.md](docs/BENCHMARK_REPORT.md) — Live latency, safety & token COGS benchmarks
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Event-bus pipeline design
- [docs/DECISIONS.md](docs/DECISIONS.md) — Architectural decision log
