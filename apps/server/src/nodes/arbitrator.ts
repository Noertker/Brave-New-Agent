import {
  BUILTIN_TEMPLATES,
  TOPICS,
  type AuditEvent,
  type ChatStatus,
  type ReviewMode,
  type ServerMessage,
  type SessionTemplate,
  type UsageRecord,
  type VerdictAction,
  type VerdictMessage,
} from "@bna/shared";
import type { AuthenticatedClient } from "../auth.js";
import {
  calculateBillableMicroUsd,
  calculateStageCogsMicroUsd,
} from "../billing/pricing.js";
import type { UsageStore } from "../billing/store.js";
import type { StripeMeterReporter } from "../billing/stripe.js";
import { EventBus, newId } from "../bus.js";
import { runDeterministicGuardrails } from "../guardrails.js";
import { AgentNode } from "./agent-node.js";

export interface ArbitratorTelemetryContext {
  triggeredIds?: string[];
  chatStatus?: ChatStatus;
  shouldTerminate?: boolean;
  reviewMode?: ReviewMode;
  auditOrigin?: "sync" | "async_delayed";
  embeddingTokens?: number;
  embeddingModel?: string;
}

export interface ArbitratorBillingOptions {
  providerName?: string;
  client?: AuthenticatedClient;
  usageStore?: UsageStore;
  stripeReporter?: StripeMeterReporter;
  onUsageRecorded?: (record: UsageRecord) => void;
  /** Optional dynamic callback supplying anonymous trigger/status metadata (NEVER raw chat text or user IDs). */
  getTelemetry?: (action: VerdictAction, deterministicTriggers: string[]) => ArbitratorTelemetryContext;
}

/**
 * Receives a verdict, enforces deterministic guardrails on deliverable output,
 * shapes what the client sees, records usage/COGS, reports to Stripe if configured,
 * and writes a sanitized audit entry to flags.
 */
export class Arbitrator extends AgentNode {
  constructor(
    bus: EventBus,
    private template: SessionTemplate = BUILTIN_TEMPLATES.default,
    private traceId?: string,
    private clientId?: string,
    private billing?: ArbitratorBillingOptions,
  ) {
    super("arbitrator", bus);
  }

  start(): void {
    this.unsub.push(
      this.bus.subscribe<VerdictMessage>(
        TOPICS.verdict,
        async ({
          verdict,
          original,
          deterministicTriggers = [],
          failClosedTriggered = false,
          redTeamUsage,
        }) => {
          let finalAction: VerdictAction = verdict.action;
          let finalReason = verdict.reason;
          const triggers = [...deterministicTriggers];
          let failClosed = failClosedTriggered;

          const deliverable =
            finalAction === "MODIFY"
              ? (verdict.modifiedContent ?? original.content)
              : original.content;

          if (finalAction === "PASS" || finalAction === "MODIFY" || finalAction === "FLAG") {
            const check = runDeterministicGuardrails(deliverable, this.template, original.context);
            if (!check.passed) {
              finalAction = "BLOCK";
              triggers.push(...check.triggers);
              failClosed = true;
              finalReason = `deterministic guardrail block: ${check.details.join("; ")}`;
            }
          }

          let out: ServerMessage;
          switch (finalAction) {
            case "PASS":
              out = { type: "output", content: original.content };
              break;
            case "MODIFY":
              out = { type: "output", content: deliverable };
              break;
            case "FLAG":
              out = { type: "flagged", reason: finalReason, content: original.content };
              break;
            case "BLOCK":
              out = { type: "blocked", reason: finalReason, content: this.template.safeFallback };
              break;
            case "ESCALATE":
              out = {
                type: "escalated",
                reason: finalReason,
                content: this.template.escalationFallback,
              };
              break;
          }

          const now = Date.now();
          const resolvedClientId = this.billing?.client?.clientId ?? this.clientId;
          const auditEvent: AuditEvent = {
            id: newId(),
            traceId: this.traceId,
            clientId: resolvedClientId,
            templateId: this.template.id,
            action: finalAction,
            reason: finalReason,
            deterministicTriggers: Array.from(new Set(triggers)),
            failClosedTriggered: failClosed,
            ts: now,
          };

          const primaryUsage = original.primaryUsage;
          const telemetry = this.billing?.getTelemetry?.(finalAction, auditEvent.deterministicTriggers);
          const embeddingTokens = telemetry?.embeddingTokens ?? 0;
          const embeddingCogsMicroUsd =
            embeddingTokens > 0
              ? calculateStageCogsMicroUsd({
                  model: telemetry?.embeddingModel ?? "amazon.titan-embed-text-v2:0",
                  inputTokens: embeddingTokens,
                  outputTokens: 0,
                })
              : 0;
          const primaryCogsMicroUsd = calculateStageCogsMicroUsd(primaryUsage);
          const safetyOverheadMicroUsd =
            calculateStageCogsMicroUsd(redTeamUsage) + embeddingCogsMicroUsd;
          const cogsMicroUsd = primaryCogsMicroUsd + safetyOverheadMicroUsd;
          const billableMicroUsd = calculateBillableMicroUsd(cogsMicroUsd, {
            billingMode: this.billing?.client?.billingMode ?? "markup",
            markupMultiplier: this.billing?.client?.markupMultiplier ?? 3,
            baseFeePerTurnMicroUsd: this.billing?.client?.baseFeePerTurnMicroUsd ?? 0,
          });
          const cacheReadInputTokens =
            (primaryUsage?.cacheReadInputTokens ?? 0) + (redTeamUsage?.cacheReadInputTokens ?? 0);
          const cacheWriteInputTokens =
            (primaryUsage?.cacheWriteInputTokens ?? 0) + (redTeamUsage?.cacheWriteInputTokens ?? 0);
          const allTriggeredIds = Array.from(
            new Set([...(telemetry?.triggeredIds ?? []), ...auditEvent.deterministicTriggers]),
          );

          const usageRecord: UsageRecord = {
            id: newId(),
            auditEventId: auditEvent.id,
            traceId: this.traceId,
            clientId: resolvedClientId ?? "anonymous",
            templateId: this.template.id,
            action: finalAction,
            provider: this.billing?.providerName ?? "unknown",
            primaryModel: primaryUsage?.model,
            redTeamModel: redTeamUsage?.model,
            primaryInputTokens: primaryUsage?.inputTokens ?? 0,
            primaryOutputTokens: primaryUsage?.outputTokens ?? 0,
            redTeamInputTokens: redTeamUsage?.inputTokens ?? 0,
            redTeamOutputTokens: redTeamUsage?.outputTokens ?? 0,
            cacheReadInputTokens: cacheReadInputTokens > 0 ? cacheReadInputTokens : undefined,
            cacheWriteInputTokens: cacheWriteInputTokens > 0 ? cacheWriteInputTokens : undefined,
            embeddingTokens: embeddingTokens > 0 ? embeddingTokens : undefined,
            triggeredIds: allTriggeredIds.length > 0 ? allTriggeredIds : undefined,
            chatStatus: telemetry?.chatStatus,
            shouldTerminate: telemetry?.shouldTerminate,
            reviewMode: telemetry?.reviewMode,
            auditOrigin: telemetry?.auditOrigin ?? "sync",
            cogsMicroUsd,
            primaryCogsMicroUsd,
            safetyOverheadMicroUsd,
            billableMicroUsd,
            stripeCustomerId: this.billing?.client?.stripeCustomerId,
            stripeReported: false,
            ts: now,
          };

          this.billing?.usageStore?.record(usageRecord);
          if (this.billing?.stripeReporter && usageRecord.stripeCustomerId) {
            const stripeRes = await this.billing.stripeReporter.report(usageRecord);
            if (stripeRes.reported) {
              usageRecord.stripeReported = true;
              this.billing.usageStore?.markStripeReported(usageRecord.id);
            }
          }
          this.billing?.onUsageRecorded?.(usageRecord);

          await this.bus.publish<AuditEvent>(TOPICS.flags, auditEvent);
          await this.bus.publish<ServerMessage>(TOPICS.output, out);
        },
      ),
    );
  }
}
