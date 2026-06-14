# Decision Log

These were debated and settled during the initial design conversation. They are
recorded so a future contributor (human or AI) doesn't re-litigate them blindly.
If you want to change one, read its **Why** first — most "obvious" alternatives
were already considered and rejected for the reasons below.

---

## 1. Reuse the `iot-session-manager` as *reference*, not as a dependency

**Decision:** Build a fresh repo. Treat the author's hand-written
`iot-session-manager` (sibling folder) as inspiration only.

**Why:** Measured, the parts worth keeping are tiny — the JWT broker auth is a
~12-line `mosquitto.conf` plus a ~23-line keygen script; the whole service is ~860
lines. The value was never the code, it was the *knowledge* of how to wire it — and
the author already has that. Submoduling ~150 lines of config you fully understand is
ceremony. The session-management Python would be rewritten anyway to fix its
weaknesses (file-based persistence, an unauthenticated admin API, coarse topic ACLs).

**Note:** Those source files carry `Copyright (c) Meta Platforms` headers (authored
there, then open-sourced). Sort out license intent before shipping a product on them.

---

## 2. WebSockets + an in-process bus, **not** MQTT

**Decision:** Clients connect over WebSockets. Agents talk over an in-process
event bus. No message broker.

**Why:** MQTT's broker gives pub/sub *semantics* — and those semantics (fan-out,
"add an observer by subscribing") genuinely match this architecture. But for the
prioritized apps the agents are all **server-side** and can live in one process;
putting a broker between two coroutines in the same process is overhead, not
flexibility. In the browser MQTT runs *over* WebSockets anyway, so MQTT wasn't buying
a better transport — only the broker, which we don't need yet. We keep the pub/sub
*model* (the topic design) in memory and skip the broker.

**Big payoff:** dropping the broker **deletes an entire security subsystem.** With
MQTT we'd need per-node credential minting and fine-grained topic ACLs (and the old
repo's ACLs were too coarse — a client could forge verdicts or read the audit
channel). Server-side agents on an in-process bus are unreachable by clients, so auth
collapses to **ordinary web auth**.

**Rejected alternatives:** plain WebSockets with a hand-rolled fan-out hub (you'd
reinvent a worse broker); NATS (a real contender — superset of MQTT, speaks MQTT
natively — but unnecessary without remote nodes, and it would mean relearning authz).

---

## 3. MQTT is the *escape hatch*, kept cheap

**Decision:** Keep the transport swappable. The `EventBus` interface is the seam.

**Why:** MQTT is genuinely right for distributed, heterogeneous devices on a local
network (the ESP32 intercom idea). If/when a real remote node appears, run a small
bridge that mirrors *one* session's topics to/from an MQTT broker — a localized
adapter, not a rewrite. The ESP32 is currently a tinkering idea with no productizable
use case, so we build nothing for it now, but the door stays open.

---

## 4. Node/TypeScript backend, **not** Python

**Decision:** The backend is Node + TypeScript (Fastify). A pnpm monorepo with a
shared package of zod contracts.

**Why:** This backend is an orchestration/I-O layer, not an ML layer — it accepts
WebSockets, routes messages, makes HTTP calls to an LLM, touches state. The usual
reason to pick Python ("AI = Python") doesn't apply because inference is a *separate*
HTTP service. Meanwhile a WS app lives or dies by its client/server message contract,
and TS lets us define that contract **once** (`@bna/shared`, zod) and share it with
the TS frontend — runtime-validated and statically typed on both ends. Node's
event-loop concurrency is the same I/O-bound model we want.

**Caveat / future:** if the red-team ever needs ML-based safety (embeddings, a local
Llama Guard classifier, NeMo Guardrails), add it as a **separate Python service** the
Node backend calls over HTTP. Don't make the whole backend Python to hedge for that.

---

## 5. In-process async agents (one process serves many sessions)

**Decision:** Agents run as in-process async work, many sessions per process.

**Why:** The work is I/O-bound (agents mostly `await` the LLM). A parked coroutine /
promise is cheap; thousands per process is the textbook event-loop case. The fears
("3000 agents in one process") don't bite because waiting on a network call isn't
CPU-bound. The real ceiling is **inference capacity** (API rate limits / GPU count),
and that's identical no matter how you arrange the agents — a broker or microservices
wouldn't raise it.

**Guardrails this implies (in the code or roadmap):** never block the event loop
(no sync I/O in a handler); never load a model in-process (HTTP to an inference
server); bound concurrency with a semaphore (done, `BoundedProvider`); run a worker
pool for cores + fault isolation; bound per-session memory.

---

## 6. A long-running container, **not** Lambda

**Decision:** Deploy as a long-running process/container. Start on Fly/Railway/Render
or AWS Fargate; EC2 only if you want to manage a VM; or any local box.

**Why:** Lambda *can* serve WebSockets via API Gateway, but it's stateless and
ephemeral — our sessions are long-lived and stateful (in-process bus, agent context),
so we'd have to externalize everything and rehydrate per message, and we'd pay Lambda
wall-clock to sit and `await` multi-second LLM calls. Persistent connections +
persistent in-memory sessions want a process that stays alive. "EC2 vs Lambda" is the
wrong axis; the axis is "long-running process vs FaaS," and we need the former. A
plain container keeps us portable (local-first + any-cloud).

**What actually needs heavy/dedicated compute:** only local model inference (GPU),
which is a separate service regardless. The orchestration backend is light.

---

## 7. Inference is provider-agnostic and bounded

**Decision:** One `InferenceProvider` interface; Claude API and local
OpenAI-compatible both implement it; all calls go through a semaphore.

**Why:** The product must run fully local (self-hosted models, local network) *and*
on any cloud. A single seam makes that a config switch, and bounding concurrency
protects both API rate limits and a local GPU. Defaults: a capable model for the
primary, a fast/cheap one for the evaluator.
