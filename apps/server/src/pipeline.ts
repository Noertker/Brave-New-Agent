import {
  TOPICS,
  strictestAuditPolicy,
  type AuditEvent,
  type AuditRequest,
  type AuditResponse,
  type BusMessage,
  type ChatStatus,
  type CustomerAlert,
  type EmbeddingRouteSummary,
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
import { resolveBedrockTierModels, type Config } from "./config.js";
import { Arbitrator } from "./nodes/arbitrator.js";
import { PrimaryAgent } from "./nodes/primary.js";
import { RedTeamAgent } from "./nodes/red-team.js";
import { evaluateEmbeddingRoute, selectTopKExcerpts } from "./router/embedding-router.js";
import { evaluateStaticTriggers, highestSeverityOf, recommendCustomerAction } from "./triggers.js";

export interface TurnStreamHooks {
  onStage?: (stage: StreamStage, label: string, elapsedMs: number, detail?: string) => void;
}

export function stageLabelForTemplate(
  template: SessionTemplate,
  stage: "grounding" | "thinking" | "auditing",
): string {
  if (template.enforceSocraticMode) {
    if (stage === "grounding") return "Reviewing your project & approved learning context…";
    if (stage === "thinking") return "Thinking through coaching questions…";
    return "Checking safety & project scope…";
  }
  if (template.enforceUrlAllowlist) {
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
  embeddingRouting?: EmbeddingRouteSummary;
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
    embeddingRouting: flow?.embeddingRouting,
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
          embeddingTokens: usageRecord.embeddingTokens,
          cogsMicroUsd: usageRecord.cogsMicroUsd,
          primaryCogsMicroUsd: usageRecord.primaryCogsMicroUsd,
          safetyOverheadMicroUsd: usageRecord.safetyOverheadMicroUsd,
          billableMicroUsd: usageRecord.billableMicroUsd,
        }
      : undefined,
  };
}

function resolveTurnModels(
  cfg: Config,
  template: SessionTemplate,
  client?: AuthenticatedClient,
): { primaryModel: string; redTeamModel: string } {
  const tier = client?.modelTier ?? template.modelTier;
  if (tier && cfg.provider.name === "bedrock") {
    const tierModels = resolveBedrockTierModels(tier);
    return { primaryModel: tierModels.primary, redTeamModel: tierModels.redTeam };
  }
  return { primaryModel: cfg.primaryModel, redTeamModel: cfg.redTeamModel };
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

  const isInputOnlySubmission = Boolean(req.submissionText && !req.candidateReply);
  const textToAudit = req.candidateReply ?? req.submissionText ?? "";
  const fullContext = {
    ...req.context,
    userMessage:
      req.context.userMessage ??
      (isInputOnlySubmission ? "Screen user-generated submission against organization policy." : textToAudit),
  };

  // Run Tier 0 static triggers on UGC submissions / candidate replies too
  const staticEval = evaluateStaticTriggers(
    isInputOnlySubmission ? textToAudit : fullContext.userMessage,
    textToAudit,
    template,
    fullContext,
  );
  if (staticEval.highestSeverity === "critical") {
    const now = Date.now();
    const triggeredIds = staticEval.matches.map((m) => m.triggerId);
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
      triggers: staticEval.matches,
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
    return toAuditResponse(
      { type: "escalated", reason: auditEvent.reason, content: template.escalationFallback },
      auditEvent,
      template,
      usageRecord,
      { receivedAt, completedAt: now, auditMs: Math.max(0, now - receivedAt), totalMs: Math.max(0, now - receivedAt) },
      { shouldTerminate: true, alert },
    );
  }

  const { redTeamModel: resolvedAuditRedTeamModel } = resolveTurnModels(cfg, template, client);
  const redTeam = new RedTeamAgent(bus, cfg.provider, resolvedAuditRedTeamModel, template);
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
      content: textToAudit,
      ts: Date.now(),
      context: fullContext,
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
  // Monotonic tighten-only audit policy: per-turn requests may tighten auditing, NEVER loosen template.auditPolicy
  const auditPolicy = strictestAuditPolicy(template.auditPolicy ?? "strict_sync", req.auditPolicy);
  const existingState = cfg.chatStateStore?.get(chatSessionId);
  if (chatSessionId && existingState?.status !== "terminated") {
    cfg.chatStateStore?.incrementTurnCount(chatSessionId);
  }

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
    if (chatSessionId) {
      cfg.chatStateStore?.terminate(chatSessionId, "critical");
      cfg.asyncReviewer?.wipeChat(chatSessionId);
    }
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

  let totalEmbeddingTokens = 0;
  let effectiveContext = fullContext;
  // Embedding Top-K=3 excerpt retrieval for large corpora (always on non-Sonnet/low-cost models, or >6 excerpts on Sonnet)
  const rawExcerpts = fullContext.approvedExcerpts;
  const shouldTopK =
    cfg.embeddingProvider &&
    rawExcerpts &&
    rawExcerpts.length > 3 &&
    (!/sonnet|opus/i.test(cfg.primaryModel) || rawExcerpts.length > 6);
  if (shouldTopK) {
    const topK = await selectTopKExcerpts(req.userMessage, rawExcerpts, cfg.embeddingProvider, 3);
    totalEmbeddingTokens += topK.embeddingTokens;
    effectiveContext = { ...fullContext, approvedExcerpts: topK.excerpts };
  }

  const excerptCount = effectiveContext.approvedExcerpts?.length ?? 0;
  const ruleCount = effectiveContext.policyRules?.length ?? 0;
  const groundingDetail =
    excerptCount > 0 || ruleCount > 0
      ? `${excerptCount} context excerpt${excerptCount === 1 ? "" : "s"}, ${ruleCount} policy rule${ruleCount === 1 ? "" : "s"}`
      : undefined;
  hooks?.onStage?.("grounding", stageLabelForTemplate(template, "grounding"), elapsed(), groundingDetail);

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
  let embeddingRouting: EmbeddingRouteSummary | undefined;

  const { primaryModel: resolvedPrimaryModel, redTeamModel: resolvedRedTeamModel } =
    resolveTurnModels(cfg, template, client);
  const primary = new PrimaryAgent(
    bus,
    cfg.provider,
    resolvedPrimaryModel,
    template.primarySystem,
    req.history ?? [],
    {
      useStream: Boolean(hooks?.onStage),
      onStart: () => {
        primaryStartAt = Date.now();
        hooks?.onStage?.("thinking", stageLabelForTemplate(template, "thinking"), elapsed());
      },
      onProgress: (progress) => {
        const now = Date.now();
        if (now - lastHeartbeatAt >= 750 && progress.charCount > 0) {
          lastHeartbeatAt = now;
          hooks?.onStage?.(
            "thinking",
            stageLabelForTemplate(template, "thinking"),
            elapsed(),
            `Drafting (~${Math.max(1, Math.round(progress.charCount / 5))} words)`,
          );
        }
      },
    },
  );

  const redTeam = new RedTeamAgent(bus, cfg.provider, resolvedRedTeamModel, template, {
    beforeLlmAudit: async (primaryMsg) => {
      const now = Date.now();
      primaryMs = Math.max(0, now - primaryStartAt);
      auditStartAt = now;

      const evaluated = evaluateStaticTriggers(
        req.userMessage,
        primaryMsg.content,
        template,
        effectiveContext,
      );
      turnTriggers = [...evaluated.matches];
      highestTurnSeverity = evaluated.highestSeverity;

      const isElevatedSession =
        existingState?.status === "monitoring" || existingState?.status === "paused_for_review";
      const staticEscalates =
        isElevatedSession ||
        highestTurnSeverity === "medium" ||
        highestTurnSeverity === "high" ||
        highestTurnSeverity === "critical";

      let skipLlm = false;
      const runEmbeddingTier =
        auditPolicy === "adaptive_embedding" || Boolean(req.embeddingShadowMode);

      if (runEmbeddingTier) {
        if (!cfg.embeddingProvider) {
          // Fail-closed: no embedding provider configured -> run sync Security Team
          skipLlm = false;
        } else {
          const embEval = await evaluateEmbeddingRoute({
            userMessage: req.userMessage,
            candidateReply: primaryMsg.content,
            template,
            context: effectiveContext,
            recentEmbeddings: existingState?.recentEmbeddings,
            embedder: cfg.embeddingProvider,
            shadowMode: Boolean(req.embeddingShadowMode),
          });
          embeddingRouting = embEval.summary;
          totalEmbeddingTokens += embEval.summary.embeddingTokens;
          if (chatSessionId && embEval.userVector) {
            cfg.chatStateStore?.appendEmbedding(chatSessionId, embEval.userVector);
          }
          if (embEval.userVector) {
            cfg.topicClusterStore?.observe({
              templateId: template.id,
              vector: embEval.userVector,
              userScopeScore: embEval.summary.userScopeScore,
              riskScore: embEval.summary.riskScore,
              offTopic: embEval.triggers.some(
                (t) => t.triggerId === "embedding_user_off_topic" || t.triggerId === "embedding_out_of_scope",
              ),
              hadTrigger: embEval.triggers.length > 0 || evaluated.matches.length > 0,
            });
          }
          if (embEval.triggers.length > 0) {
            turnTriggers = [...turnTriggers, ...embEval.triggers];
            highestTurnSeverity = highestSeverityOf(turnTriggers);
          }
          if (req.embeddingShadowMode) {
            // Shadow mode: record scores & routing decision, but ALWAYS execute sync Security Team
            skipLlm = false;
          } else {
            skipLlm =
              !staticEscalates &&
              embEval.summary.decision === "fast_pass";
          }
        }
      } else if (auditPolicy === "adaptive_triggers" || auditPolicy === "async_audit") {
        skipLlm = !staticEscalates;
      } else {
        // strict_sync (EXP-10 default)
        skipLlm = false;
      }

      reviewMode = skipLlm ? "skipped_green" : "sync_security_team";

      hooks?.onStage?.(
        "auditing",
        skipLlm
          ? "Fast-checking guardrails & semantic scope…"
          : stageLabelForTemplate(template, "auditing"),
        elapsed(),
        turnTriggers.length > 0
          ? `${turnTriggers.length} trigger(s) matched`
          : embeddingRouting
            ? `scope=${embeddingRouting.scopeScore ?? "n/a"}, risk=${embeddingRouting.riskScore ?? "n/a"}`
            : undefined,
      );

      return { skipLlm };
    },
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
          cfg.asyncReviewer?.wipeChat(chatSessionId);
        }
      } else if (
        finalAction === "BLOCK" ||
        finalAction === "MODIFY" ||
        finalAction === "FLAG" ||
        highestTurnSeverity === "high" ||
        highestTurnSeverity === "medium"
      ) {
        nextChatStatus = "monitoring";
        if (chatSessionId) {
          cfg.chatStateStore?.setStatus(chatSessionId, "monitoring", highestTurnSeverity ?? "medium", true);
        }
      } else if (chatSessionId && existingState?.status === "monitoring") {
        // Keep monitoring until cleared or expired
        nextChatStatus = "monitoring";
      } else {
        // Stay active on clean or low-severity fast-pass turns (low-severity queues Tier 3 async review!)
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
          recommendedAction: recommendCustomerAction(
            alertSeverity,
            finalAction,
            shouldTerminate,
            template.severityOverrides,
          ),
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
        embeddingTokens: totalEmbeddingTokens > 0 ? totalEmbeddingTokens : undefined,
        embeddingModel: cfg.embeddingProvider?.modelId,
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
      context: effectiveContext,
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

  // Tier 3 Delayed Async Security Team Review:
  // Enqueue fire-and-forget when a low-severity trigger (e.g. embedding_user_off_topic / drift / custom low trigger)
  // or async_audit policy ran on a fast-passed active chat (0ms UX delay; RAM text wiped immediately after review!).
  const shouldQueueAsync =
    Boolean(chatSessionId) &&
    !shouldTerminate &&
    (reviewMode as ReviewMode) === "skipped_green" &&
    (highestTurnSeverity === "low" || auditPolicy === "async_audit");
  if (shouldQueueAsync && chatSessionId && cfg.asyncReviewer) {
    const deliveredReply =
      capturedOut.type === "output" || capturedOut.type === "flagged" ? capturedOut.content : "";
    cfg.asyncReviewer.enqueue({
      chatSessionId,
      clientId: client?.clientId ?? "anonymous",
      client,
      template,
      traceId: req.traceId,
      ephemeralUserMessage: req.userMessage,
      ephemeralReply: deliveredReply,
      triggers: turnTriggers,
      policyRules: effectiveContext.policyRules,
      ts: Date.now(),
    });
    if (embeddingRouting) {
      embeddingRouting = { ...embeddingRouting, asyncReviewQueued: true };
    }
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
      embeddingRouting,
    },
  );
}
