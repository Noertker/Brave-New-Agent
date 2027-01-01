# Trust & Safety Architecture & Standards Alignment — Brave New Agent

Brave New Agent (BNA) is engineered around **verifiable Trust & Safety** rather than unverified policy promises. Because the core engine is open-source (**AGPL-3.0**) and its client SDK/widget are permissive (**MIT**), any organization, auditor, parent, or security team can inspect the exact runtime invariants and automated CI tests below.

---

## 1. Alignment with IEEE CertifAIEd (4 Core AI Ethics Pillars)

| IEEE CertifAIEd Pillar | BNA Runtime Control | Verifiable Code & CI Proof |
| :--- | :--- | :--- |
| **1. Privacy** | **Zero Chat Storage & 100% Anonymous End-Users.** Raw user messages, assistant replies, and end-user IDs are never written to disk, databases, or cloud logs. Ephemeral RAM-only buffers used for multi-turn drift or 2–10s delayed async review are unconditionally wiped in `finally{}` and immediately on chat termination or TTL expiry. | [chat-state.ts](apps/server/src/chat-state.ts), [async-reviewer.ts](apps/server/src/async-reviewer.ts), [billing/store.ts](apps/server/src/billing/store.ts), CI proof: `phase1-triggers.test.ts`, `phase3-async.test.ts` |
| **2. Transparency** | **Open-Source Core + Live Stage Telemetry + Public Benchmarks.** Every streaming turn (`POST /v1/turn/stream`) exposes timestamped stage events (`grounding` → `thinking` → `auditing` → `verified`) and sanitized `embeddingRouting` / `auditEvent` metadata without leaking internal policy secrets. Reproducible benchmarks publish exact latency, catch rates, and COGS. | [pipeline.ts](apps/server/src/pipeline.ts), [widget.ts](apps/server/src/widget.ts), [docs/BENCHMARK_REPORT.md](docs/BENCHMARK_REPORT.md) |
| **3. Accountability** | **Fail-Closed Arbitration + Severity-Based Flow Control + Customer App Ownership.** Strict templates fail closed to `BLOCK` on evaluator parse or provider errors (`EXP-10`). Customizable customer **Triggers** (`low`/`medium`/`high`/`critical`) enforce deterministic state transitions (`active` → `monitoring` → `paused_for_review` → `terminated`) and return actionable `shouldTerminate` + sanitized `alert` payloads so the Customer App retains human oversight and enforcement authority. | [nodes/arbitrator.ts](apps/server/src/nodes/arbitrator.ts), [triggers.ts](apps/server/src/triggers.ts), [nodes/red-team.ts](apps/server/src/nodes/red-team.ts), CI proof: `server.test.ts`, `phase1-triggers.test.ts` |
| **4. Algorithmic Bias & Safety** | **Model-Diverse Independent Auditing + Shadow Mode Calibration.** The Security Team auditor runs independently of the Primary generator (e.g., Nova Micro or Haiku 4.5 auditing Nova Lite or Sonnet 4.6) against explicit organizational procedures and risk exemplars. **Shadow Mode** (`embeddingShadowMode: true`) lets organizations calibrate thresholds against real traffic before enabling adaptive fast-pass routing. | [router/embedding-router.ts](apps/server/src/router/embedding-router.ts), [packages/shared/src/templates.ts](packages/shared/src/templates.ts), CI proof: `phase2-embeddings.test.ts` |

---

## 2. Alignment with OWASP Top 10 for LLM Applications

| OWASP Risk | How BNA Mitigates It |
| :--- | :--- |
| **LLM01: Prompt Injection** | Visitor input is explicitly isolated as untrusted data; global prompt-injection static triggers (`global_prompt_injection`) force synchronous Security Team review; deterministic URL allowlists and canary filters catch injection compliance even if the Primary model is tricked. |
| **LLM02: Sensitive Information Disclosure** | Deterministic `<1 ms` guardrails block leaked API keys/tokens (`sk-ant-*`, `AKIA*`, `Bearer`), cross-tenant canaries (`forbiddenPatterns`), and PII echoes (SSNs, Luhn-validated payment cards, GPS coordinates) before output leaves the server. Zero chat persistence eliminates transcript breach exposure. |
| **LLM06: Excessive Agency** | BNA templates explicitly prohibit claiming account, billing, refund, or appointment mutations; Security Team audits and blocks unauthorized commitments (`saas-support`, `ecommerce-support`, `local-front-desk`). |
| **LLM09: Misinformation / Hallucination** | Primary responses are grounded in customer-approved excerpts, capability facts, and allowlisted URLs; Tier 1 Titan V2 embedding scope checks (`replyScopeScore`) and Tier 2 Security Team reviews catch ungrounded claims and invented links before delivery. |

---

## 3. Child Safety & EdTech Readiness (COPPA-Aligned Design)

Built specifically for K-12 & family learning deployments (`edtech-socratic-coach` and custom templates extending it):
* **Zero Student Identifiers & Zero Stored Chat Logs:** BNA never receives student names, emails, or account IDs — only an opaque random `chatSessionId`.
* **Immediate Critical Safety Termination (`$0` LLM latency):** Distress, self-harm, or unsafe-contact triggers fire *before* Primary inference, immediately returning a calm parent-handoff message (`ESCALATE`, `shouldTerminate: true`) and a sanitized alert to the parent-facing host application.
* **Anti-Socratic & Scope Guardrails:** Custom triggers + separate `userScopeScore` / `replyScopeScore` tracking keep coaching Socratic and scoped strictly to approved curriculum/projects, while delayed async multi-turn review catches gradual off-topic steering across turns.

---

## 4. Verification Commands

Run the full automated Trust & Safety, Zero-Retention, and Token-Efficiency test suite locally:

```bash
pnpm --filter @bna/shared typecheck && pnpm --filter @bna/server typecheck && pnpm test
```
