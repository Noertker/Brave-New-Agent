# Security & Privacy Architecture — Brave New Agent

Brave New Agent is designed from the ground up for **Zero Chat Storage** and **100% Anonymous End-Users**:

1. **Zero Chat Retention:** BNA never persists user messages, assistant replies, or conversation transcripts to disk, databases, or logs.
2. **Zero End-User Identity:** BNA never accepts or stores user IDs, emails, IPs, or user counts. Per-chat flow control (`active` -> `monitoring` -> `paused_for_review` -> `terminated`) uses only an ephemeral, random `chatSessionId` held strictly in RAM with automatic TTL eviction.
3. **Actionable Customer Alerts:** When a trigger fires or a chat terminates (`shouldTerminate: true`), BNA passes a sanitized `alert` object back to the Customer App, which owns all user identity and decides how to notify a parent, escalate to support, or suspend/ban a user.
4. **Fail-Closed Auditing:** Strict safety templates fail closed to `BLOCK` on evaluator errors, unparseable verdicts, unapproved URLs, credential patterns, or sensitive PII echoes.

## Reporting a Vulnerability
Please open a private security advisory on GitHub (`Noertker/Brave-New-Agent`) rather than filing a public issue with exploit details.
