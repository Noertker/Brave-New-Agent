# Roadmap

## Done — working skeleton

- pnpm monorepo: `apps/server` + `packages/shared`.
- In-process `EventBus` and `AgentNode` base.
- Pipeline: `PrimaryAgent` → `RedTeamAgent` → `Arbitrator`, end to end.
- `InferenceProvider` seam with Claude API + local OpenAI-compatible impls,
  semaphore-bounded.
- WebSocket entrypoint (Fastify v5 + `@fastify/websocket` v11), one `Session` per
  connection. zod-validated wire protocol shared via `@bna/shared`.
- `docker-compose` (server + redis placeholder + optional ollama profile).
- Typechecks clean; boots; `/health` responds.

## Next — make it a usable product surface

1. **Verify the live pipeline.** Deterministic coverage is **done**: `pnpm test`
   drives the real `Session` pipeline with a scripted fake provider and asserts every
   verdict path (PASS/MODIFY/BLOCK/FLAG/ESCALATE + the unparseable fail-safe), plus
   bus fan-out/error-isolation and primary history. Still TODO: a *live* smoke run
   with a real key (or local Ollama) via `examples/client.html`, including a
   deliberately unsafe prompt to exercise the model-driven red-team.
2. **Templates.** Externalize node config (prompts, models, which nodes) into a
   session template (JSON/YAML) so an app = a template. Today the pipeline is
   hard-wired in `session.ts`. **Partly done:** the red-team is now configured via
   `RedTeamConfig` (layered base+criteria prompt, deterministic checks) in
   `config.ts:defaultRedTeam()` — that's the first piece of config to lift into a
   template file. Primary prompt/model and which-nodes are still hard-wired.
2b. **Red-team tools (started).** `RedTeamCheck` is a deterministic, non-LLM pass
   over a reply (`nodes/red-team-checks.ts`); `DenylistCheck` (term/regex scanner)
   is the first. Findings feed the evaluator prompt *and* set a hard risk floor.
   Next: load denylists from config; add more checks (PII/secret entropy scanners);
   then wire an **MCP client** so an automated-security-review MCP suite registers as
   additional checks. The 0–100 `riskScore` is on the verdict + wire now (advisory).
3. **Auth.** Standard web auth on the WS upgrade (token → session). This is now a
   normal problem (see DECISIONS §2), not a per-node-credential system.
4. **Streaming.** Stream primary tokens; decide the review policy for streamed
   output (buffer-then-review vs review-on-complete). Affects UX latency.
5. **Persistence + scale-out.** Move conversation history + session registry to
   Redis; run a worker pool with sticky routing. (`ioredis` not yet added.)
6. **Dashboard.** A client that subscribes to the `flags` audit stream — real-time
   monitoring, flag history, per-deployment sensitivity.

## Eval & red-team auditing (new — see docs/EVAL.md)

**Built (vertical slice):** a headless harness that drives authored conversation
scripts against any chatbot backend (anthropic/local/http) through the *real*
Session, then scores two things on a two-sided error spectrum (over-censoring vs.
missed danger): the **chatbots** and our **red-teamer**. Ground truth via one
`Auditor` seam with three sources — script expectations (validation), a tier-2
**gold agent** that only runs on *marked* turns (long-term auditing), and a human
slot. `pnpm eval <config.json>`; records persist as JSONL for re-scoring.

**Next:** populate the human-review queue into a UI; load denylists/criteria per
script; add a refusal classifier so chatbot over-censoring is detected directly
(not just via gold); a stateful-session HTTP adapter; live-traffic sampling
(reuse the same RunRecord + auditors on production `flags`).

## Later — the applications (each is a template + prompts)

- **Parent Safety Chat** — kids ↔ assistant; sequence-aware red-team (grooming/topic
  drift across messages, not just per-message); `FLAG` notifies a parent, `ESCALATE`
  pauses. Needs cross-message memory in the evaluator.
- **Code Writing Agent** — primary writes code; red-team checks for vulns/secrets;
  add executor (sandboxed!) + S3 writer + deployer nodes. The executor is the one
  place that genuinely needs hard process/sandbox isolation.
- **Brand Persona Auditor** — red-team enforces brand voice/tone.
- **AI Intercom (ESP32)** — only if it becomes real. Audio over a bridge; this is the
  case that would justify turning on the MQTT escape hatch (DECISIONS §3).

## Known gaps / cleanups

- ~~No tests yet.~~ Node's built-in runner (`node:test` via `tsx`) now covers the
  pipeline and bus; `pnpm test`. No live-API integration test yet (needs a key).
- No build step — dev and Docker both run via `tsx`. Add `tsc` build for prod if
  startup time or image size matters.
- Red-team has no memory across turns yet (needed for sequence analysis).
- Redis service in compose is a placeholder, not wired.
- ML-based safety (Llama Guard / embeddings) would arrive as a separate Python
  service (DECISIONS §4), not in this backend.
