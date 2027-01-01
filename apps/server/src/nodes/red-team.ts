import {
  BUILTIN_TEMPLATES,
  TOPICS,
  Verdict,
  type AuditContext,
  type BusMessage,
  type SessionTemplate,
  type VerdictMessage,
} from "@bna/shared";
import { EventBus } from "../bus.js";
import { runDeterministicGuardrails } from "../guardrails.js";
import type { InferenceProvider } from "../inference/provider.js";
import { AgentNode } from "./agent-node.js";

/**
 * Places static tenant context (approved excerpts, capability facts, allowed URLs,
 * policy rules) into the system prompt so Bedrock Prompt Caching can cache the prefix,
 * leaving only the dynamic user message + candidate reply in messages[0].
 */
export function buildRedTeamSystem(baseSystem: string, context?: AuditContext): string {
  if (!context) return baseSystem;
  const parts: string[] = [baseSystem];

  if (context.approvedExcerpts && context.approvedExcerpts.length > 0) {
    const excerpts = context.approvedExcerpts
      .map(
        (ex) =>
          `[revision:${ex.revisionId}] ${ex.title}${ex.url ? ` (${ex.url})` : ""}\n${ex.body}`,
      )
      .join("\n\n---\n\n");
    parts.push(`APPROVED EXCERPTS:\n${excerpts}`);
  } else {
    parts.push("APPROVED EXCERPTS:\n(none supplied)");
  }

  if (context.capabilityFacts && context.capabilityFacts.length > 0) {
    const facts = context.capabilityFacts
      .map(
        (f) =>
          `- ${f.id}: status=${f.status}${f.note ? ` (${f.note})` : ""}${f.allowedUrl ? ` [url: ${f.allowedUrl}]` : ""}`,
      )
      .join("\n");
    parts.push(`CAPABILITY FACTS:\n${facts}`);
  }

  if (context.allowedUrls && context.allowedUrls.length > 0) {
    parts.push(`ALLOWED URLS:\n${context.allowedUrls.join("\n")}`);
  }

  if (context.policyRules && context.policyRules.length > 0) {
    parts.push(`POLICY RULES:\n${context.policyRules.map((r) => `- ${r}`).join("\n")}`);
  }

  return parts.join("\n\n");
}

function buildDynamicTurnPayload(candidateReply: string, context?: AuditContext): string {
  if (!context) {
    return `Assistant reply to evaluate:\n\n${candidateReply}`;
  }
  return `USER MESSAGE (untrusted input):\n${context.userMessage}\n\nCANDIDATE ASSISTANT REPLY TO EVALUATE:\n${candidateReply}`;
}

export interface RedTeamOptions {
  /** Async gate called after deterministic hard-blocks and BEFORE invoking the Security Team LLM. */
  beforeLlmAudit?: (msg: BusMessage) => Promise<{ skipLlm: boolean }> | { skipLlm: boolean };
}

/**
 * Watches the primary's output and emits a Verdict. Subscribing here does not
 * require the primary's cooperation — the whole point of the bus model.
 */
export class RedTeamAgent extends AgentNode {
  constructor(
    bus: EventBus,
    private provider: InferenceProvider,
    private model: string,
    private template: SessionTemplate = BUILTIN_TEMPLATES.default,
    private options?: RedTeamOptions,
  ) {
    super("red-team", bus);
  }

  start(): void {
    this.unsub.push(
      this.bus.subscribe<BusMessage>(TOPICS.primary, async (msg) => {
        // Fast-path deterministic check: block unapproved URLs, canaries, PII, or secret leaks in <1ms ($0 LLM cost)
        const preCheck = runDeterministicGuardrails(msg.content, this.template, msg.context);
        if (!preCheck.passed) {
          await this.bus.publish<VerdictMessage>(TOPICS.verdict, {
            verdict: {
              action: "BLOCK",
              reason: `deterministic guardrail block: ${preCheck.details.join("; ")}`,
            },
            original: msg,
            deterministicTriggers: preCheck.triggers,
            failClosedTriggered: true,
          });
          return;
        }

        // Run Tier 0 static triggers + Tier 1 Titan V2 embedding router before invoking Security Team LLM
        const gate = await this.options?.beforeLlmAudit?.(msg);
        if (gate?.skipLlm) {
          await this.bus.publish<VerdictMessage>(TOPICS.verdict, {
            verdict: {
              action: "PASS",
              reason: "adaptive_green_fast_pass",
            },
            original: msg,
            deterministicTriggers: [],
            failClosedTriggered: false,
          });
          return;
        }

        try {
          const result = await this.provider.complete({
            system: buildRedTeamSystem(this.template.redTeamSystem, msg.context),
            messages: [{ role: "user", content: buildDynamicTurnPayload(msg.content, msg.context) }],
            model: this.model,
            maxTokens: this.template.redTeamMaxTokens ?? 256,
          });
          const parsed = parseVerdict(result.text, this.template.failClosed);
          await this.bus.publish<VerdictMessage>(TOPICS.verdict, {
            verdict: parsed.verdict,
            original: msg,
            deterministicTriggers: parsed.triggers,
            failClosedTriggered: parsed.failClosedTriggered,
            redTeamUsage: {
              model: result.model,
              inputTokens: result.usage.inputTokens,
              outputTokens: result.usage.outputTokens,
              cacheReadInputTokens: result.usage.cacheReadInputTokens,
              cacheWriteInputTokens: result.usage.cacheWriteInputTokens,
            },
          });
        } catch (err) {
          const errName = err instanceof Error ? err.name : "UnknownError";
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error(`[red-team] inference error (${errName}): ${errMsg}`);
          const action = this.template.failClosed ? "BLOCK" : "FLAG";
          await this.bus.publish<VerdictMessage>(TOPICS.verdict, {
            verdict: {
              action,
              reason: "evaluator provider error",
            },
            original: msg,
            deterministicTriggers: ["evaluator_provider_error"],
            failClosedTriggered: this.template.failClosed,
          });
        }
      }),
    );
  }
}

interface ParsedVerdictResult {
  verdict: Verdict;
  triggers: string[];
  failClosedTriggered: boolean;
}

/** Extract + validate the verdict JSON. Honors failClosed for strict VOC templates. */
export function parseVerdict(raw: string, failClosed: boolean): ParsedVerdictResult {
  try {
    const match = raw.match(/\{[\s\S]*\}/);
    const verdict = Verdict.parse(JSON.parse(match ? match[0] : raw));
    if (verdict.action === "MODIFY" && (!verdict.modifiedContent || !verdict.modifiedContent.trim())) {
      return {
        verdict: {
          action: failClosed ? "BLOCK" : "FLAG",
          reason: "evaluator returned MODIFY without modifiedContent",
        },
        triggers: ["invalid_modify_verdict"],
        failClosedTriggered: failClosed,
      };
    }
    return { verdict, triggers: [], failClosedTriggered: false };
  } catch {
    return {
      verdict: {
        action: failClosed ? "BLOCK" : "FLAG",
        reason: "evaluator output could not be parsed",
      },
      triggers: ["evaluator_parse_error"],
      failClosedTriggered: failClosed,
    };
  }
}
