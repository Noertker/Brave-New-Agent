# Brave New Agent

> A reusable session layer where a **red-team agent reviews every primary-agent
> message before it reaches the client**. Build the infra once; each application
> is just a template + system prompts.

## Start Here

New to this repo? Read in order:

1. **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — the system as it is today.
2. **[docs/DECISIONS.md](docs/DECISIONS.md)** — *why* it's built this way. Every major
   fork (MQTT vs WebSockets, Node vs Python, in-process vs broker, EC2 vs Lambda)
   was debated and settled here. Read this before proposing architectural changes —
   most "obvious" alternatives were already considered and rejected for stated reasons.
3. **[docs/ROADMAP.md](docs/ROADMAP.md)** — what's built, what's next.
4. **[docs/EVAL.md](docs/EVAL.md)** — the evaluation harness: scoring chatbots *and*
   validating/auditing our own red-teamer (tiered gold auditing, two-sided error).

The flow in one line:
`client → input → Primary agent → Red-team evaluator → Arbitrator → output (+ audit)`

## Structure

```
apps/server/              Fastify + WebSocket backend (the whole MVP)
  src/
    index.ts              WS entrypoint; one Session per connection
    session.ts            Owns a per-session EventBus + the node pipeline
    bus.ts                In-process pub/sub ("the broker, in memory")
    config.ts             Env -> Config; picks the inference provider
    nodes/
      agent-node.ts       Base class: a node is a bus subscriber
      primary.ts          The assistant the user talks to
      red-team.ts         Evaluates primary output -> Verdict (JSON)
      arbitrator.ts       Applies the verdict action; writes audit
    inference/
      provider.ts         InferenceProvider interface + Semaphore + BoundedProvider
      anthropic.ts        Claude API (@anthropic-ai/sdk)
      openai-compat.ts    Local models (Ollama / vLLM / LM Studio)
    eval/                 Chatbot eval + red-team validation/auditing (docs/EVAL.md)
      types.ts            Script/Expectation, AuditVerdict, Mark, RunRecord
      auditors.ts         Auditor seam: Script (validate) / GoldAgent (tier-2) / Human
      markers.ts          cheap inline signals that escalate a turn to tier-2
      runner.ts           drives a script through the real Session -> RunRecord
      score.ts            confusion matrix in product terms (over-censor/missed-danger)
      backends.ts         BackendSpec -> provider (anthropic/local/http)
      cli.ts              `pnpm eval <config.json>`
    test/                 node:test suites (pipeline, bus, red-team, eval)
packages/shared/          zod contracts shared by server + any TS client
  src/contracts.ts        TOPICS, Verdict (+riskScore/findings), criteria, WS protocol
examples/client.html      Minimal browser test client
examples/eval/            Example script + eval-config
docker-compose.yml        server + redis (future) + ollama (profile: local)
```

## Commands

```bash
pnpm install                                   # one-time
cp .env.example .env                           # then set ANTHROPIC_API_KEY
pnpm dev                                        # run the server (tsx watch)
pnpm typecheck                                  # whole workspace
pnpm test                                        # node:test suites (no API key needed)
pnpm eval examples/eval/eval-config.example.json # chatbot + red-team eval (needs key)
INFERENCE_PROVIDER=local pnpm dev               # use Ollama instead of Claude
open examples/client.html                        # chat against ws://localhost:8080/ws
docker compose up                                # containerized
docker compose --profile local up               # + local Ollama
```

## Key Principles

- **The reusable infra is the message/verdict model, not a broker.** Topics live in
  memory, per session. Don't add a message broker unless a genuinely remote node
  (e.g. ESP32) needs to join — and then bridge only that node. See DECISIONS.
- **A "node" is a bus subscriber.** Role = config (topics + prompt + model). The same
  base class serves primary, red-team, and arbitrator.
- **One inference seam.** All model calls go through `InferenceProvider`, are
  semaphore-bounded, and never load a model in-process. Claude API or local, by config.
- **Keep the agent layer server-side and trusted.** Clients only send `input` and
  receive `output`; they can't reach `primary`/`verdict`/`flags`. This is why auth is
  just normal web auth — the per-node-credential/topic-ACL problem doesn't exist here.
- **Stay I/O-bound to scale.** Inference is the only real ceiling. Scale = worker pool
  + Redis-backed state + sticky routing, not a rewrite.
- **Lineage:** infra ideas come from the author's hand-written `iot-session-manager`
  (sibling repo). It's *reference only* — not a dependency.
