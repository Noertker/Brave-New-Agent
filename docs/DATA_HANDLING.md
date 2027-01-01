# Data Handling, Retention & Privacy Disclosure — Brave New Agent

This document summarizes how Brave New Agent (BNA) processes end-user text, which upstream model providers are invoked, what telemetry is retained, and how BNA supports COPPA/FERPA-aligned customer deployments.

---

## 1. Upstream Model Providers & Processing Region

When deployed on the managed AWS Bedrock stack (`INFERENCE_PROVIDER=bedrock`):

| Role | Default Model(s) (`BNA_MODEL_TIER`) | Provider | AWS Region | Training on Customer Data? |
| :--- | :--- | :--- | :--- | :---: |
| **Primary Generator** | `us.amazon.nova-lite-v1:0` (`testing`) · `us.anthropic.claude-haiku-4-5-20251001-v1:0` (`value`) · `us.anthropic.claude-sonnet-4-6` (`premium`) | Amazon Bedrock | `us-east-1` (US East — N. Virginia) | **No** (AWS Bedrock contractual zero-training guarantee) |
| **Security Team Auditor** | `us.amazon.nova-micro-v1:0` (`testing`) · `us.anthropic.claude-haiku-4-5-20251001-v1:0` (`value`/`premium`) | Amazon Bedrock | `us-east-1` | **No** |
| **Tier 1 Embeddings** | `amazon.titan-embed-text-v2:0` (512-dim normalized) | Amazon Bedrock | `us-east-1` | **No** |

*Self-hosted deployments may alternatively configure Anthropic API (`INFERENCE_PROVIDER=anthropic`) or local Ollama (`INFERENCE_PROVIDER=local`) where data never leaves the operator's infrastructure.*

---

## 2. Zero Chat Storage & Exact Retention Schedule

| Data Class | Stored to Disk / DB? | In-Memory Lifecycle | Contains Raw User Text or User IDs? |
| :--- | :---: | :--- | :---: |
| **End-User Messages & Assistant Replies** | **Never** | Processed transiently during the turn; immediately discarded when the turn completes. | N/A (not stored) |
| **Tier 3 Delayed Async Review Buffer** | **Never** | Held strictly in ephemeral RAM for the short debounce window (default **3 seconds**, max 4 turns) and **unconditionally wiped inside `finally{}`** immediately after review, on chat termination, or on process shutdown. | Ephemeral RAM only; zeroed immediately |
| **Anonymous Chat State (`chatSessionId`)** | **Never** | Keyed only by a random per-chat UUID (no user IDs). Stores only status (`active` / `monitoring` / `terminated`), turn count, trigger hit count, and up to 3 L2-normalized 512-dim embedding vectors. **30-minute TTL** (LRU-capped at 10,000 chats) and wiped on termination. | **No** |
| **Anonymous Topic Clusters** | **Never** | RAM-only normalized centroids and aggregate hit counts (max 200 clusters). | **No** |
| **Usage & Anonymous Trigger Telemetry (`UsageRecord`)** | **Yes** (durable AWS DynamoDB via `BNA_USAGE_DYNAMO_TABLE` with 90-day TTL in managed cloud deployments, or local JSONL via `BNA_USAGE_STORE_PATH`) | Sanitized billing & trigger ledger with bounded RAM window and O(1) per-client daily/monthly spend counters: `clientId`, `templateId`, `action`, token counts, COGS/billable micro-USD, `triggeredIds`, `chatStatus`, `shouldTerminate`, `auditOrigin`, timestamp. | **No** (verified by automated CI tests in `phase1-triggers.test.ts`, `phase3-async.test.ts`, & `usage-ledger.test.ts`) |

---

## 3. End-User Anonymity & Customer App Boundary

* **BNA is strictly user-dataless:** Customer applications must **never** send student names, emails, IP addresses, or account IDs to BNA. Only a random, per-chat UUID (`chatSessionId`) is used for ephemeral flow control.
* **Termination is per-chat, not per-account:** When BNA returns `shouldTerminate: true` and a sanitized `CustomerAlert`, BNA immediately ends that `chatSessionId` and short-circuits follow-up turns at `$0`. Account-level enforcement (such as pausing a student's account until a parent reviews it) **must be enforced server-side by the Customer App**, which owns user authentication.
* **Untrusted browser proxy rule:** Customer proxies calling `/v1/turn` or `/v1/turn/stream` should construct `templateId` and `context` server-side (ignoring browser-supplied values) and strip `usage`, `auditEvent`, and `alert.triggers` from the final `done` frame before forwarding to end-user browsers.

---

## 4. COPPA & FERPA Position

* Because BNA **never collects, receives, or persists Personal Information** from children (no persistent user identifiers, no stored chat transcripts, no behavioral profiles across sessions, no ad/training use), BNA is architected to act purely as a **zero-retention real-time safety processor** supporting COPPA- and FERPA-aligned host applications.
* Host applications serving children under 13 remain the primary COPPA operator responsible for verifiable parental consent, account-level pause/resume controls, parent notifications, and disclosing BNA (and AWS Bedrock `us-east-1`) as a sub-processor in their Privacy Policy.
