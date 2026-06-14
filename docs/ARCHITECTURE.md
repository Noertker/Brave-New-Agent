# Architecture

## The one idea

Every application is the same shape: a **primary agent** produces a message, a
**red-team agent** evaluates it, and an **arbitrator** decides what the client
actually sees. The session infrastructure never changes between applications —
only the templates (which nodes, which topics) and the system prompts do.

```
                       ┌──────────────── one Session, one in-process EventBus ───────────────┐
 client ──WS──▶ input ─┤                                                                      │
                       │   Primary ──▶ primary ──▶ Red-team ──▶ verdict ──▶ Arbitrator        │
                       │                                                       │   │           │
                       │                                              output ◀─┘   └─▶ flags   │
 client ◀──WS──────────┤◀─────────────────────────────────────────────────────────────┐       │
                       └──────────────────────────────────────────────────────────────┘       │
                                                                       (audit / dashboard) ────┘
```

## Components

### Edge: WebSocket
Browsers and apps connect over a single WebSocket (`/ws`). One connection = one
`Session`. The wire protocol is defined once as zod schemas in `@bna/shared`
(`ClientMessage`, `ServerMessage`) and shared with any TS client, so the contract
is type-checked on both ends and validated at runtime on the server.

### Session (`session.ts`)
Owns a private `EventBus` and instantiates the node pipeline for that one client.
Per-session bus instances mean topic names need no session prefix — the instance is
the isolation boundary. Subscribes to `output` (→ forward to client) and `flags`
(→ audit log; a dashboard would subscribe here).

### EventBus (`bus.ts`)
A tiny in-process publish/subscribe map: `subscribe(topic, handler)` /
`publish(topic, msg)`. Handler errors are caught per-handler so one bad subscriber
can't break a publish. **This is "the broker" — in memory.** It exists to give us
pub/sub *semantics* (fan-out, add-an-observer-by-subscribing) without operating a
real broker. See DECISIONS §"MQTT vs in-process bus".

### Nodes (`nodes/`)
A node is a bus subscriber; role is configuration.
- **PrimaryAgent** — subscribes `input`, keeps conversation history, calls the
  provider, publishes `primary`.
- **RedTeamAgent** — subscribes `primary`. It (1) runs any deterministic
  `RedTeamCheck`s over the reply, (2) asks the model for a strict-JSON `Verdict`
  (`action`, `reason`, `riskScore` 0–100, `findings[]`) against a fixed safety
  **base prompt layered with app-specific named criteria**, then (3) merges the
  check findings in and raises `riskScore` to at least the floor implied by the
  worst deterministic severity — a hardcoded hit can escalate concern but never
  be argued down. Publishes `verdict`; fails safe to `FLAG` if the JSON won't parse.
  What it watches for and which checks run are `RedTeamConfig` (a template input).
- **Arbitrator** — subscribes `verdict`, maps the action to a `ServerMessage`
  (`PASS`/`MODIFY`→output, `FLAG`→flagged, `BLOCK`→safe fallback, `ESCALATE`→paused),
  attaches `riskScore` to the client message, publishes `output`, and always writes
  an audit entry to `flags`. The score is advisory — `action` governs delivery.

### Red-team checks (`nodes/red-team-checks.ts`)
The `RedTeamCheck` interface is a deterministic, non-LLM pass over a reply that
returns `Finding`s — the seam for "tools" that don't trust the model alone.
`DenylistCheck` (term/regex scanner) is the first concrete one; a future MCP suite
of automated security tools plugs in here as additional `RedTeamCheck`s. Findings
both inform the evaluator (passed into its prompt) and set a hard risk floor.

### Inference (`inference/`)
One interface, `InferenceProvider.complete()`. Implementations: `AnthropicProvider`
(Claude API) and `OpenAICompatProvider` (Ollama/vLLM/LM Studio/llama.cpp). Every call
goes through `BoundedProvider`, which wraps a `Semaphore` so concurrent in-flight
calls are capped (inference is the real scaling ceiling). Models never load
in-process — always an HTTP call to an API or a local inference server.

## Topics

| Topic     | Published by | Consumed by              | Meaning                         |
|-----------|--------------|--------------------------|---------------------------------|
| `input`   | Session      | Primary                  | client message in               |
| `primary` | Primary      | Red-team                 | candidate reply (pre-review)    |
| `verdict` | Red-team     | Arbitrator               | evaluation result               |
| `output`  | Arbitrator   | Session → client         | what the client actually sees   |
| `flags`   | Arbitrator   | Session (audit/dashboard)| every decision, logged          |

## Scaling model

The workload is I/O-bound (agents mostly `await` LLM calls), which Node's event loop
handles in the thousands per process. The path when one process isn't enough:

1. Move `PrimaryAgent` history + the session registry into **Redis**.
2. Run a **pool of server processes/containers** (≈ CPU cores).
3. **Sticky-route** each WS connection (by session id) to a worker.

The node/bus code doesn't change — it never knew where state lived. The ceiling is
inference capacity (API rate limits or GPU count), not the agent topology.

## Deployment

It's one long-running container (needs a persistent process for stateful WS sessions —
not Lambda). Run it on Fly/Railway/Render (simplest), AWS Fargate (no VM), an EC2 if
you want one, or any box on a local network. Redis is a managed instance or a
container. Local inference is a separate Ollama/vLLM service. Same image everywhere,
so local-first and any-cloud both hold.
