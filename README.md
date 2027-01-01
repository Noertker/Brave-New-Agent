# Brave New Agent (BNA)

**Open-source, real-time audited AI safety & coaching engine** — built with **Zero Chat Storage** and **100% Anonymous End-Users**.

Every conversation turn flows through lightweight customizable **Triggers**, a fail-closed **Security Team (Red-Team) Agent**, and a deterministic **Arbitrator** (`PASS` / `MODIFY` / `BLOCK` / `FLAG` / `ESCALATE`) *before* a single token reaches the end-user.

```
Customer App / <bna-chat>
   │  (anonymous chatSessionId, context, custom triggers)
   ▼
Primary Agent ──▶ Tier 0 Guardrails & Triggers (<1ms, $0)
                       │
                       ├── Critical Trigger / Hard Block ──▶ Arbitrator (BLOCK/ESCALATE, $0 LLM audit)
                       ├── Clean (adaptive_triggers) ──────▶ Arbitrator (PASS, 0 Red-Team tokens)
                       └── Triggered / strict_sync ────────▶ Security Team Agent ──▶ Arbitrator
                                                                                        │
                                                                 ┌──────────────────────┴───────────────────────┐
                                                                 ▼                                              ▼
                                                   Verified Reply / SSE Stream                     Anonymous Trigger Telemetry
                                                + chatStatus / shouldTerminate / alert            (ZERO chat text, ZERO user IDs)
```

## Key Capabilities

- **Zero Chat Storage & 100% Anonymous End-Users:** BNA never writes user prompts, replies, or user IDs to disk, databases, or logs. Per-chat flow control (`active` → `monitoring` → `paused_for_review` → `terminated`) lives strictly in ephemeral RAM keyed by a random `chatSessionId`. When a chat should terminate (`shouldTerminate: true`), BNA passes a sanitized `alert` back to your app, which owns user identity and enforcement.
- **Customizable Triggers & Adaptive Token Efficiency:** Configure custom keyword/regex triggers (`low`, `medium`, `high`, `critical`) per turn alongside built-in URL allowlists, canary/secret filters, and PII echo blockers. Opt into `auditPolicy: "adaptive_triggers"` to skip the Security Team LLM on clean turns (`0` Red-Team tokens) while keeping `strict_sync` fail-closed mode available for regulated workloads.
- **Best-in-Class Audited Streaming (`POST /v1/turn/stream`):** Streams live timestamped stage telemetry (`grounding` → `thinking` → `auditing` → `verified`) and verified text chunks over SSE — guaranteeing unverified or unsafe tokens never flash on screen.
- **Standalone Customer Chat UX (`<bna-chat>`):** Zero-dependency Shadow-DOM Web Component served at `/widget/bna-chat.js` (and previewable at `/embed`) with expandable thinking timelines, timestamps, starter chips, light/dark themes, and automatic termination handling.
- **Multi-Provider Inference + Prompt Caching:** Runs on **AWS Bedrock** (`Converse` / `ConverseStream` with automatic `cachePoint` prompt caching), **Anthropic API**, or **local Ollama**.
- **Built-in COGS, Margin & Stripe Billing Dashboard:** Tracks exact per-client token COGS (including `0.10×` cache reads / `1.25×` cache writes), billable margin, Stripe Billing Meters, and anonymous Trigger Telemetry at `/dashboard`.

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
| `POST /v1/audit` | Client Bearer | Audit-only sidecar endpoint for an externally generated candidate reply |
| `GET /v1/templates` | Client Bearer | List templates permitted for the client key |
| `GET /widget/bna-chat.js` | Public (MIT) | Zero-dependency `<bna-chat>` Web Component |
| `GET /embed` | Public | Interactive customer UX preview & embed snippet generator |
| `GET /playground` | Public UI | Real-time guardrail & poisoned-output tester |
| `GET /dashboard` | Admin Key UI | Usage, Bedrock COGS, Stripe meters & anonymous Trigger Telemetry |
| `GET /v1/admin/triggers` | Admin Bearer | Anonymous trigger counts & zero-retention status JSON |

## Built-in Templates

- `roadschool-coach` — Kid-safe Socratic project coach with strict scope, PII, and child-safety guardrails
- `voc-saas` — Grounded B2B SaaS support preventing roadmap hallucinations & unavailable capability claims
- `voc-ecommerce` — Storefront assistant preventing unauthorized promo codes, refunds, and medical claims
- `voc-local` — Multi-location service front desk preventing clinical/legal advice and PII echoes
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

- [docs/AWS_BEDROCK_DEPLOY.md](docs/AWS_BEDROCK_DEPLOY.md) — Deploying on AWS Bedrock + ECS Fargate via SST v4 (`$0` NAT Gateway)
- [docs/BENCHMARK_REPORT.md](docs/BENCHMARK_REPORT.md) — Live latency, safety & token COGS benchmarks
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Event-bus pipeline design
- [docs/DECISIONS.md](docs/DECISIONS.md) — Architectural decision log
