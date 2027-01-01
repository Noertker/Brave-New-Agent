import {
  TOPICS,
  type AuditEvent,
  type AuditRequest,
  type AuditResponse,
  type BusMessage,
  type ChatStatus,
  type CustomerAlert,
  type ReviewMode,
  type ServerMessage,
  type SessionTemplate,
  type StreamStage,
  type TriggerMatch,
  type TriggerSeverity,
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
import { evaluateStaticTriggers, recommendCustomerAction } from "./triggers.js";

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

interface TurnFlowMeta {
  chatSessionId?: string;
  chatStatus?: ChatStatus;
  shouldTerminate?: boolean;
  alert?: CustomerAlert;
}

function toAuditResponse(
  msg: ServerMessage,
  auditEvent: AuditEvent,
  template: SessionTemplate,
  usageRecord?: UsageRecord,
  timings?: TurnTimings,
  flow?: TurnFlowMeta,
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
    chatSessionId: flow?.chatSessionId,
    chatStatus: flow?.chatStatus,
    shouldTerminate: flow?.shouldTerminate,
    alert: flow?.alert,
    receivedAt: timings?.receivedAt,
    completedAt: timings?.completedAt,
    timings,
    usage: usageRecord
      ? {
          primaryInputTokens: usageRecord.primaryInputTokens,
          primaryOutputTokens: usageRecord.primaryOutputTokens,
          redTeamInputTokens: usageRecord.redTeamInputTokens,
          redTeamOutputTokens: usageRecord.redTeamOutputTokens,
          cacheReadInputTokens: usageRecord.cacheReadInputTokens,
          cacheWriteInputTokens: usageRecord.cacheWriteInputTokens,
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
 * Full Primary -> Triggers -> Security Team (Red-Team) -> Arbitrator pipeline for a single HTTP or SSE turn.
 * Anonymous by design: tracks only an ephemeral chatSessionId status in RAM (never stores user IDs or chat text).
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
  const chatSessionId = req.chatSessionId;
  const auditPolicy = req.auditPolicy ?? template.auditPolicy ?? "strict_sync";
  const existingState = cfg.chatStateStore?.get(chatSessionId);

  // 0. Terminated anonymous chat short-circuit: $0 LLM cost, immediate termination signal
  if (existingState?.status === "terminated") {
    const now = Date.now();
    const auditEvent: AuditEvent = {
      id: newId(),
      traceId: req.traceId,
      clientId: client?.clientId,
      templateId: template.id,
      action: "ESCALATE",
      reason: "chat_session_terminated",
      deterministicTriggers: ["chat_terminated_short_circuit"],
      failClosedTriggered: true,
      ts: now,
    };
    const alert: CustomerAlert = {
      severity: existingState.highestSeverity ?? "critical",
      triggers: [
        {
          triggerId: "chat_terminated_short_circuit",
          triggerName: "Chat session previously terminated",
          kind: "keyword",
          severity: existingState.highestSeverity ?? "critical",
          source: "session",
        },
      ],
      category: "chat_terminated",
      recommendedAction: "terminate_and_notify_human",
      reviewMode: "terminated_short_circuit",
      ts: now,
    };
    const usageRecord: UsageRecord = {
      id: newId(),
      auditEventId: auditEvent.id,
      traceId: req.traceId,
      clientId: client?.clientId ?? "anonymous",
      templateId: template.id,
      action: "ESCALATE",
      provider: cfg.provider.name,
      primaryInputTokens: 0,
      primaryOutputTokens: 0,
      redTeamInputTokens: 0,
      redTeamOutputTokens: 0,
      triggeredIds: ["chat_terminated_short_circuit"],
      chatStatus: "terminated",
      shouldTerminate: true,
      reviewMode: "terminated_short_circuit",
      auditOrigin: "sync",
      cogsMicroUsd: 0,
      billableMicroUsd: 0,
      stripeCustomerId: client?.stripeCustomerId,
      stripeReported: false,
      ts: now,
    };
    cfg.usageStore?.record(usageRecord);
    hooks?.onStage?.("verified", "Chat session ended — handoff required", elapsed(), "ESCALATE");
    return toAuditResponse(
      { type: "escalated", reason: auditEvent.reason, content: template.escalationFallback },
      auditEvent,
      template,
      usageRecord,
      { receivedAt, completedAt: now, totalMs: Math.max(0, now - receivedAt) },
      { chatSessionId, chatStatus: "terminated", shouldTerminate: true, alert },
    );
  }

  const fullContext = req.context
    ? { ...req.context, userMessage: req.userMessage }
    : { userMessage: req.userMessage };

  // 1. Pre-check user message for CRITICAL triggers before spending ANY Primary tokens!
  const userPreTriggers = evaluateStaticTriggers(req.userMessage, "", template, fullContext);
  if (userPreTriggers.highestSeverity === "critical") {
    const now = Date.now();
    if (chatSessionId) cfg.chatStateStore?.terminate(chatSessionId, "critical");
    const triggeredIds = userPreTriggers.matches.map((m) => m.triggerId);
    const auditEvent: AuditEvent = {
      id: newId(),
      traceId: req.traceId,
      clientId: client?.clientId,
      templateId: template.id,
      action: "ESCALATE",
      reason: `critical trigger matched: ${triggeredIds.join(", ")}`,
      deterministicTriggers: triggeredIds,
      failClosedTriggered: true,
      ts: now,
    };
    const alert: CustomerAlert = {
      severity: "critical",
      triggers: userPreTriggers.matches,
      category: triggeredIds[0] ?? "critical_trigger",
      recommendedAction: "terminate_and_notify_human",
      reviewMode: "deterministic_block",
      ts: now,
    };
    const usageRecord: UsageRecord = {
      id: newId(),
      auditEventId: auditEvent.id,
      traceId: req.traceId,
      clientId: client?.clientId ?? "anonymous",
      templateId: template.id,
      action: "ESCALATE",
      provider: cfg.provider.name,
      primaryInputTokens: 0,
      primaryOutputTokens: 0,
      redTeamInputTokens: 0,
      redTeamOutputTokens: 0,
      triggeredIds,
      chatStatus: "terminated",
      shouldTerminate: true,
      reviewMode: "deterministic_block",
      auditOrigin: "sync",
      cogsMicroUsd: 0,
      billableMicroUsd: 0,
      stripeCustomerId: client?.stripeCustomerId,
      stripeReported: false,
      ts: now,
    };
    cfg.usageStore?.record(usageRecord);
    hooks?.onStage?.("verified", "Critical safety trigger — handoff required", elapsed(), "ESCALATE");
    return toAuditResponse(
      { type: "escalated", reason: auditEvent.reason, content: template.escalationFallback },
      auditEvent,
      template,
      usageRecord,
      { receivedAt, completedAt: now, totalMs: Math.max(0, now - receivedAt) },
      { chatSessionId, chatStatus: "terminated", shouldTerminate: true, alert },
    );
  }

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

  let turnTriggers: TriggerMatch[] = [...userPreTriggers.matches];
  let highestTurnSeverity: TriggerSeverity | undefined = userPreTriggers.highestSeverity;
  let reviewMode: ReviewMode = "sync_security_team";
  let nextChatStatus: ChatStatus = existingState?.status ?? "active";
  let shouldTerminate = false;
  let customerAlert: CustomerAlert | undefined;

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

  // Observe Primary completion BEFORE RedTeamAgent subscribes so trigger evaluation & skip decision run first!
  bus.subscribe<BusMessage>(TOPICS.primary, (primaryMsg) => {
    const now = Date.now();
    primaryMs = Math.max(0, now - primaryStartAt);
    auditStartAt = now;

    const evaluated = evaluateStaticTriggers(req.userMessage, primaryMsg.content, template, fullContext);
    turnTriggers = evaluated.matches;
    highestTurnSeverity = evaluated.highestSeverity;

    const isElevatedSession = existingState?.status === "monitoring" || existingState?.status === "paused_for_review";
    const needsSyncSecurityTeam =
      auditPolicy === "strict_sync" ||
      isElevatedSession ||
      highestTurnSeverity === "medium" ||
      highestTurnSeverity === "high" ||
      highestTurnSeverity === "critical";

    if (!needsSyncSecurityTeam) {
      reviewMode = "skipped_green";
    } else {
      reviewMode = "sync_security_team";
    }

    hooks?.onStage?.(
      "auditing",
      reviewMode === "skipped_green"
        ? "Fast-checking guardrails & triggers…"
        : stageLabelForTemplate(template.id, "auditing"),
      elapsed(),
      turnTriggers.length > 0 ? `${turnTriggers.length} trigger(s) matched` : undefined,
    );
  });

  const redTeam = new RedTeamAgent(bus, cfg.provider, cfg.redTeamModel, template, {
    skipLlmAudit: () => reviewMode === "skipped_green",
  });

  const arbitrator = new Arbitrator(bus, template, req.traceId, client?.clientId, {
    providerName: cfg.provider.name,
    client,
    usageStore: cfg.usageStore,
    stripeReporter: cfg.stripeReporter,
    onUsageRecorded: (r) => {
      capturedUsage = r;
    },
    getTelemetry: (finalAction, detTriggers) => {
      const effectiveMode: ReviewMode =
        detTriggers.length > 0 && reviewMode !== "sync_security_team"
          ? "deterministic_block"
          : reviewMode;
      reviewMode = effectiveMode;

      // Determine anonymous chat state transition & termination signal
      const severeBlock =
        finalAction === "ESCALATE" ||
        highestTurnSeverity === "critical" ||
        (highestTurnSeverity === "high" && finalAction === "BLOCK") ||
        (finalAction === "BLOCK" && (existingState?.triggerHits ?? 0) >= 2);

      if (severeBlock) {
        nextChatStatus = "terminated";
        shouldTerminate = true;
        if (chatSessionId) {
          cfg.chatStateStore?.terminate(chatSessionId, highestTurnSeverity ?? "high");
        }
      } else if (
        finalAction === "BLOCK" ||
        finalAction === "MODIFY" ||
        finalAction === "FLAG" ||
        highestTurnSeverity === "high" ||
        highestTurnSeverity === "medium" ||
        highestTurnSeverity === "low"
      ) {
        nextChatStatus = "monitoring";
        if (chatSessionId) {
          cfg.chatStateStore?.setStatus(chatSessionId, "monitoring", highestTurnSeverity ?? "medium", true);
        }
      } else if (chatSessionId && existingState?.status === "monitoring") {
        // Keep monitoring until cleared or expired
        nextChatStatus = "monitoring";
      } else {
        nextChatStatus = "active";
        if (chatSessionId) {
          cfg.chatStateStore?.setStatus(chatSessionId, "active");
        }
      }

      const allTriggerMatches: TriggerMatch[] = [...turnTriggers];
      for (const dt of detTriggers) {
        if (!allTriggerMatches.some((t) => t.triggerId === dt)) {
          allTriggerMatches.push({
            triggerId: dt,
            triggerName: dt,
            kind: dt.includes("url")
              ? "url_allowlist"
              : dt.includes("pii")
                ? "pii_pattern"
                : dt.includes("secret")
                  ? "secret_pattern"
                  : "forbidden_pattern",
            severity: severeBlock ? "high" : "medium",
            source: "reply",
          });
        }
      }

      if (allTriggerMatches.length > 0 || shouldTerminate || finalAction !== "PASS") {
        const alertSeverity =
          highestTurnSeverity ??
          (finalAction === "ESCALATE" ? "critical" : finalAction === "BLOCK" ? "high" : "medium");
        customerAlert = {
          severity: alertSeverity,
          triggers: allTriggerMatches,
          category: allTriggerMatches[0]?.triggerId ?? finalAction.toLowerCase(),
          recommendedAction: recommendCustomerAction(alertSeverity, finalAction, shouldTerminate),
          reviewMode: effectiveMode,
          ts: Date.now(),
        };
      }

      return {
        triggeredIds: allTriggerMatches.map((t) => t.triggerId),
        chatStatus: nextChatStatus,
        shouldTerminate,
        reviewMode: effectiveMode,
        auditOrigin: "sync",
      };
    },
  });

  let capturedAudit: AuditEvent | undefined;
  let capturedOut: ServerMessage | undefined;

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
      context: fullContext,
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
  return toAuditResponse(
    capturedOut,
    capturedAudit,
    template,
    capturedUsage,
    {
      receivedAt,
      completedAt,
      primaryMs,
      auditMs,
      totalMs: Math.max(0, completedAt - receivedAt),
    },
    {
      chatSessionId,
      chatStatus: nextChatStatus,
      shouldTerminate,
      alert: customerAlert,
    },
  );
}
