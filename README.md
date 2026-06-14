# Brave New Agent

A reusable AI-safety session layer: a **red-team agent reviews every primary-agent
message before it reaches the client**, and an arbitrator applies a verdict
(`PASS` / `MODIFY` / `BLOCK` / `FLAG` / `ESCALATE`). Build the infrastructure once;
each application (kids-safety chat, code-review agent, brand-voice auditor) is just a
different template and set of system prompts.

```
client ──input──▶ Primary ──primary──▶ Red-team ──verdict──▶ Arbitrator ──output──▶ client
                                                                  └─────flags────▶ audit/dashboard
```

## Quickstart

```bash
pnpm install
cp .env.example .env          # set ANTHROPIC_API_KEY=...
pnpm dev                      # server on http://localhost:8080
open examples/client.html     # chat in the browser
```

Prefer local models? No API key needed:

```bash
# needs Ollama running with a model pulled, e.g. `ollama pull llama3.1`
INFERENCE_PROVIDER=local pnpm dev
```

Containerized:

```bash
docker compose up                  # Claude API (set ANTHROPIC_API_KEY in env)
docker compose --profile local up  # + local Ollama
```

## How it fits together

- **`apps/server`** — Fastify + WebSocket backend. One `Session` per connection, each
  with a private in-process event bus and the primary→red-team→arbitrator pipeline.
- **`packages/shared`** — zod contracts (the WS protocol, `Verdict`, topics) shared by
  the server and any TypeScript client, so the message contract is type-checked on both ends.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — the design.
- [docs/DECISIONS.md](docs/DECISIONS.md) — the reasoning behind every major choice.
- [docs/ROADMAP.md](docs/ROADMAP.md) — status and next steps.

## Status

Working skeleton: typechecks, boots, runs the full pipeline end-to-end. Not yet built:
auth, persistence/Redis, dashboard, the per-application templates. See the roadmap.
