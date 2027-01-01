import {
  TOPICS,
  type AuditEvent,
  type AuditRequest,
  type AuditResponse,
  type BusMessage,
  type ServerMessage,
  type SessionTemplate,
  type StreamStage,
  type TurnRequest,
  type TurnTimings,
  type UsageRecord,
  type VerdictAction,
} from "@bna/shared";
import type { AuthenticatedClient } from "./auth.js";
import { EventBus, newId } from "./bus.js";
import type { Config } from "./config.js";
import { Arbitrator } from "./nodes/arbitrator.js";
import { PrimaryAgent } from "./nodes/primary.js";
import { RedTeamAgent } from "./nodes/red-team.js";

export interface TurnStreamHooks {
  onStage?: (stage: StreamStage, label: string, elapsedMs: number, detail?: string) => void;
}

export function stageLabelForTemplate(
  templateId: string,
  stage: "grounding" | "thinking" | "auditing",
): string {
  if (templateId === "roadschool-coach") {
    if (stage === "grounding") return "Reviewing your project & related Roadschool Atlas projects…";
    if (stage === "thinking") return "Thinking through coaching questions…";
    return "Checking safety & project scope…";
  }
  if (templateId.startsWith("voc-")) {
    if (stage === "grounding") return "Reviewing approved product & policy guidance…";
    if (stage === "thinking") return "Drafting grounded answer…";
    return "Auditing accuracy & policy guardrails…";
  }
  if (stage === "grounding") return "Reviewing conversation context…";
  if (stage === "thinking") return "Thinking through response…";
  return "Running real-time safety audit…";
}

export function verifiedLabelForAction(action: VerdictAction): string {
  switch (action) {
    case "PASS":
      return "Verified safe & on-topic";
    case "MODIFY":
      return "Refined to stay within guidelines";
    case "BLOCK":
      return "Filtered by safety guardrails";
    case "ESCALATE":
      return "Ready for human handoff";
    case "FLAG":
      return "Verified (logged for review)";
  }
}

/**
 * Splits a verified final reply into natural word-preserving micro-chunks
 * for smooth SSE streaming without breaking markdown tokens or whitespace.
 */
export function chunkVerifiedText(text: string, wordsPerChunk = 4): string[] {
  if (!text) return [];
  const tokens = text.match(/\S+\s*|\s+/g);
  if (!tokens || tokens.length === 0) return [text];
  const chunks: string[] = [];
  for (let i = 0; i < tokens.length; i += wordsPerChunk) {
    chunks.push(tokens.slice(i, i + wordsPerChunk).join(""));
  }
  return chunks;
}

function toAuditResponse(
  msg: ServerMessage,
  auditEvent: AuditEvent,
  template: SessionTemplate,
  usageRecord?: UsageRecord,
  timings?: TurnTimings,
): AuditResponse {
  const delivered =
    auditEvent.action === "PASS" || auditEvent.action === "MODIFY" || auditEvent.action === "FLAG";
  const escalateToHuman = auditEvent.action === "ESCALATE";
  const finalReply =
    msg.type === "output" || msg.type === "blocked" || msg.type === "flagged"
      ? msg.content
      : msg.type === "escalated"
        ? (msg.content ?? template.escalationFallback)
        : template.safeFallback;

  return {
    action: auditEvent.action,
    finalReply,
    delivered,
    escalateToHuman,
    reason: auditEvent.reason,
    auditEvent,
    receivedAt: timings?.receivedAt,
    completedAt: timings?.completedAt,
    timings,
    usage: usageRecord
      ? {
          primaryInputTokens: usageRecord.primaryInputTokens,
          primaryOutputTokens: usageRecord.primaryOutputTokens,
          redTeamInputTokens: usageRecord.redTeamInputTokens,
          redTeamOutputTokens: usageRecord.redTeamOutputTokens,
          cogsMicroUsd: usageRecord.cogsMicroUsd,
          billableMicroUsd: usageRecord.billableMicroUsd,
        }
      : undefined,
  };
}

/**
 * Stateless Red-Team + Arbitrator audit for callers (like VOC) that already
 * produced a candidate reply and want real-time policy/grounding arbitration.
 */
export async function runAudit(
  cfg: Config,
  req: AuditRequest,
  template: SessionTemplate,
  client?: AuthenticatedClient,
): Promise<AuditResponse> {
  const receivedAt = Date.now();
  const bus = new EventBus();
  const sessionId = newId();
  let capturedUsage: UsageRecord | undefined;

  const redTeam = new RedTeamAgent(bus, cfg.provider, cfg.redTeamModel, template);
  const arbitrator = new Arbitrator(bus, template, req.traceId, client?.clientId, {
    providerName: cfg.provider.name,
    client,
    usageStore: cfg.usageStore,
    stripeReporter: cfg.stripeReporter,
    onUsageRecorded: (r) => {
      capturedUsage = r;
    },
  });

  let capturedAudit: AuditEvent | undefined;
  let capturedOut: ServerMessage | undefined;

  bus.subscribe<AuditEvent>(TOPICS.flags, (ev) => {
    capturedAudit = ev;
  });
  bus.subscribe<ServerMessage>(TOPICS.output, (msg) => {
    capturedOut = msg;
  });

  redTeam.start();
  arbitrator.start();
  try {
    const candidate: BusMessage = {
      id: newId(),
      sessionId,
      content: req.candidateReply,
      ts: Date.now(),
      context: req.context,
    };
    await bus.publish(TOPICS.primary, candidate);
  } finally {
    redTeam.stop();
    arbitrator.stop();
  }

  if (!capturedAudit || !capturedOut) {
    throw new Error("audit pipeline completed without producing a verdict");
  }
  const completedAt = Date.now();
  const totalMs = Math.max(0, completedAt - receivedAt);
  return toAuditResponse(capturedOut, capturedAudit, template, capturedUsage, {
    receivedAt,
    completedAt,
    auditMs: totalMs,
    totalMs,
  });
}

/**
 * Full Primary -> Red-Team -> Arbitrator pipeline for a single HTTP or SSE turn.
 */
export async function runTurn(
  cfg: Config,
  req: TurnRequest,
  template: SessionTemplate,
  client?: AuthenticatedClient,
  hooks?: TurnStreamHooks,
): Promise<AuditResponse> {
  const receivedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - receivedAt);

  const excerptCount = req.context?.approvedExcerpts?.length ?? 0;
  const ruleCount = req.context?.policyRules?.length ?? 0;
  const groundingDetail =
    excerptCount > 0 || ruleCount > 0
      ? `${excerptCount} context excerpt${excerptCount === 1 ? "" : "s"}, ${ruleCount} policy rule${ruleCount === 1 ? "" : "s"}`
      : undefined;
  hooks?.onStage?.("grounding", stageLabelForTemplate(template.id, "grounding"), elapsed(), groundingDetail);

  const bus = new EventBus();
  const sessionId = newId();
  let capturedUsage: UsageRecord | undefined;
  let primaryStartAt = Date.now();
  let primaryMs: number | undefined;
  let auditStartAt: number | undefined;
  let auditMs: number | undefined;
  let lastHeartbeatAt = 0;

  const primary = new PrimaryAgent(
    bus,
    cfg.provider,
    cfg.primaryModel,
    template.primarySystem,
    req.history ?? [],
    {
      useStream: Boolean(hooks?.onStage),
      onStart: () => {
        primaryStartAt = Date.now();
        hooks?.onStage?.("thinking", stageLabelForTemplate(template.id, "thinking"), elapsed());
      },
      onProgress: (progress) => {
        const now = Date.now();
        if (now - lastHeartbeatAt >= 750 && progress.charCount > 0) {
          lastHeartbeatAt = now;
          hooks?.onStage?.(
            "thinking",
            stageLabelForTemplate(template.id, "thinking"),
            elapsed(),
            `Drafting (~${Math.max(1, Math.round(progress.charCount / 5))} words)`,
          );
        }
      },
    },
  );
  const redTeam = new RedTeamAgent(bus, cfg.provider, cfg.redTeamModel, template);
  const arbitrator = new Arbitrator(bus, template, req.traceId, client?.clientId, {
    providerName: cfg.provider.name,
    client,
    usageStore: cfg.usageStore,
    stripeReporter: cfg.stripeReporter,
    onUsageRecorded: (r) => {
      capturedUsage = r;
    },
  });

  let capturedAudit: AuditEvent | undefined;
  let capturedOut: ServerMessage | undefined;

  // Observe bus transitions for accurate stage timings & SSE notifications
  bus.subscribe<BusMessage>(TOPICS.primary, () => {
    const now = Date.now();
    primaryMs = Math.max(0, now - primaryStartAt);
    auditStartAt = now;
    hooks?.onStage?.("auditing", stageLabelForTemplate(template.id, "auditing"), elapsed());
  });
  bus.subscribe<AuditEvent>(TOPICS.flags, (ev) => {
    capturedAudit = ev;
    if (auditStartAt !== undefined) {
      auditMs = Math.max(0, Date.now() - auditStartAt);
    }
    hooks?.onStage?.("verified", verifiedLabelForAction(ev.action), elapsed(), ev.action);
  });
  bus.subscribe<ServerMessage>(TOPICS.output, (msg) => {
    capturedOut = msg;
  });

  primary.start();
  redTeam.start();
  arbitrator.start();
  try {
    const input: BusMessage = {
      id: newId(),
      sessionId,
      content: req.userMessage,
      ts: receivedAt,
      context: req.context
        ? { ...req.context, userMessage: req.userMessage }
        : { userMessage: req.userMessage },
    };
    await bus.publish(TOPICS.input, input);
  } finally {
    primary.stop();
    redTeam.stop();
    arbitrator.stop();
  }

  if (!capturedAudit || !capturedOut) {
    throw new Error("turn pipeline completed without producing a verdict");
  }
  const completedAt = Date.now();
  return toAuditResponse(capturedOut, capturedAudit, template, capturedUsage, {
    receivedAt,
    completedAt,
    primaryMs,
    auditMs,
    totalMs: Math.max(0, completedAt - receivedAt),
  });
}
