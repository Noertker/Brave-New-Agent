import {
  TOPICS,
  type AuditEvent,
  type AuditRequest,
  type AuditResponse,
  type BusMessage,
  type ServerMessage,
  type SessionTemplate,
  type TurnRequest,
  type UsageRecord,
} from "@bna/shared";
import type { AuthenticatedClient } from "./auth.js";
import { EventBus, newId } from "./bus.js";
import type { Config } from "./config.js";
import { Arbitrator } from "./nodes/arbitrator.js";
import { PrimaryAgent } from "./nodes/primary.js";
import { RedTeamAgent } from "./nodes/red-team.js";

function toAuditResponse(
  msg: ServerMessage,
  auditEvent: AuditEvent,
  template: SessionTemplate,
  usageRecord?: UsageRecord,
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
  return toAuditResponse(capturedOut, capturedAudit, template, capturedUsage);
}

/**
 * Full Primary -> Red-Team -> Arbitrator pipeline for a single HTTP turn.
 */
export async function runTurn(
  cfg: Config,
  req: TurnRequest,
  template: SessionTemplate,
  client?: AuthenticatedClient,
): Promise<AuditResponse> {
  const bus = new EventBus();
  const sessionId = newId();
  let capturedUsage: UsageRecord | undefined;

  const primary = new PrimaryAgent(
    bus,
    cfg.provider,
    cfg.primaryModel,
    template.primarySystem,
    req.history ?? [],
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

  bus.subscribe<AuditEvent>(TOPICS.flags, (ev) => {
    capturedAudit = ev;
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
      ts: Date.now(),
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
  return toAuditResponse(capturedOut, capturedAudit, template, capturedUsage);
}
