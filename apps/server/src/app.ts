import websocket from "@fastify/websocket";
import {
  AuditRequest,
  ClientMessage,
  TriggerTestRequest,
  TurnRequest,
  getTemplate,
  listTemplates,
  type ServerMessage,
} from "@bna/shared";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import {
  ApiKeyAuthenticator,
  ClientRateLimiter,
  extractBearerToken,
  isTemplateAllowed,
  type AuthenticatedClient,
} from "./auth.js";
import { AsyncReviewCoordinator } from "./async-reviewer.js";
import { JsonlUsageStore } from "./billing/store.js";
import { AnonymousChatStateStore } from "./chat-state.js";
import type { Config } from "./config.js";
import { renderDashboardHtml } from "./dashboard.js";
import { runDeterministicGuardrails } from "./guardrails.js";
import { chunkVerifiedText, runAudit, runTurn } from "./pipeline.js";
import { renderPlaygroundHtml } from "./playground.js";
import { AnonymousTopicClusterStore } from "./router/topic-clusters.js";
import { Session } from "./session.js";
import { evaluateStaticTriggers, validateCustomerTriggers } from "./triggers.js";
import { renderChatWidgetJs, renderEmbedPageHtml } from "./widget.js";
import { buildWidgetManifest, renderChatWidgetV2Js } from "./widget-v2.js";

function parseOptionalNumber(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export async function buildServer(cfg: Config, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? true, bodyLimit: 256 * 1024 });
  await app.register(websocket);

  const usageStore = cfg.usageStore ?? new JsonlUsageStore();
  await usageStore.init?.();
  const chatStateStore = cfg.chatStateStore ?? new AnonymousChatStateStore();
  const topicClusterStore = cfg.topicClusterStore ?? new AnonymousTopicClusterStore();
  const asyncReviewer =
    cfg.asyncReviewer ??
    new AsyncReviewCoordinator({
      provider: cfg.provider,
      model: cfg.redTeamModel,
      chatStateStore,
      usageStore,
      debounceMs: Number(process.env.BNA_ASYNC_REVIEW_DELAY_MS || "3000"),
      webhookUrl: cfg.alertWebhookUrl,
    });

  const staticCustomTemplates = { ...(cfg.customTemplates ?? {}) };
  const resolvedCfg: Config = {
    ...cfg,
    usageStore,
    chatStateStore,
    topicClusterStore,
    asyncReviewer,
    customTemplates: { ...staticCustomTemplates },
  };

  const authenticator = new ApiKeyAuthenticator(
    resolvedCfg.auth ?? { apiKeys: [], allowUnauthenticated: true },
  );
  const rateLimiter = new ClientRateLimiter();

  let lastControlPlaneReloadAt: number | null = null;
  async function reloadControlPlane(): Promise<{
    customTemplatesLoaded: number;
    dynamicApiKeysLoaded: number;
    loadedAt: number;
  }> {
    if (!resolvedCfg.controlPlaneStore) {
      const now = Date.now();
      return {
        customTemplatesLoaded: Object.keys(resolvedCfg.customTemplates ?? {}).length,
        dynamicApiKeysLoaded: authenticator.dynamicKeyCount,
        loadedAt: now,
      };
    }
    const snap = await resolvedCfg.controlPlaneStore.loadSnapshot();
    resolvedCfg.customTemplates = {
      ...staticCustomTemplates,
      ...snap.customTemplates,
    };
    authenticator.setDynamicKeys(snap.hashedApiKeys);
    lastControlPlaneReloadAt = snap.loadedAt;
    return {
      customTemplatesLoaded: Object.keys(resolvedCfg.customTemplates).length,
      dynamicApiKeysLoaded: authenticator.dynamicKeyCount,
      loadedAt: snap.loadedAt,
    };
  }

  if (resolvedCfg.controlPlaneStore) {
    await reloadControlPlane();
  }
  const refreshMs = resolvedCfg.controlPlaneRefreshMs ?? 30_000;
  const controlPlaneTimer =
    resolvedCfg.controlPlaneStore && refreshMs > 0
      ? setInterval(() => {
          reloadControlPlane().catch((err) => {
            app.log.error(
              `[control-plane] background refresh failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          });
        }, refreshMs)
      : undefined;
  controlPlaneTimer?.unref();

  app.addHook("onClose", async () => {
    if (controlPlaneTimer) clearInterval(controlPlaneTimer);
    await asyncReviewer.shutdown();
    await usageStore.flush?.();
  });

  function authenticateHttp(request: FastifyRequest, reply: FastifyReply): AuthenticatedClient | null {
    const token = extractBearerToken(request.headers.authorization, request.headers["x-api-key"]);
    const client = authenticator.authenticate(token);
    if (!client) {
      reply.code(401).send({ error: "unauthorized" });
      return null;
    }
    return client;
  }

  function authenticateAdminHttp(request: FastifyRequest, reply: FastifyReply): boolean {
    const token = extractBearerToken(request.headers.authorization, request.headers["x-api-key"]);
    if (!authenticator.authenticateAdmin(token)) {
      reply.code(401).send({ error: "admin_unauthorized" });
      return false;
    }
    return true;
  }

  function enforceRateLimit(client: AuthenticatedClient, reply: FastifyReply): boolean {
    const check = rateLimiter.check(client.clientId, client.rateLimitPerMinute);
    if (!check.allowed) {
      reply.header("Retry-After", String(check.retryAfterSec));
      reply.code(429).send({
        error: "rate_limited",
        message: "Too many requests — please wait a moment and try again.",
        retryAfterSec: check.retryAfterSec,
      });
      return false;
    }
    return true;
  }

  function enforceBudgetAndTurnCaps(
    client: AuthenticatedClient,
    chatSessionId: string | undefined,
    reply: FastifyReply,
  ): boolean {
    if (client.dailyBudgetMicroUsd !== undefined) {
      const dailySpend = usageStore.getClientSpendMicroUsd(client.clientId, "daily");
      if (dailySpend >= client.dailyBudgetMicroUsd) {
        reply.code(402).send({
          error: "budget_exceeded",
          window: "daily",
          message: "Daily usage budget reached for this API key.",
        });
        return false;
      }
    }
    if (client.monthlyBudgetMicroUsd !== undefined) {
      const monthlySpend = usageStore.getClientSpendMicroUsd(client.clientId, "monthly");
      if (monthlySpend >= client.monthlyBudgetMicroUsd) {
        reply.code(402).send({
          error: "budget_exceeded",
          window: "monthly",
          message: "Monthly usage budget reached for this API key.",
        });
        return false;
      }
    }
    if (client.maxTurnsPerChat !== undefined && chatSessionId) {
      const state = chatStateStore.get(chatSessionId);
      if (state && state.turnCount >= client.maxTurnsPerChat) {
        reply.code(429).send({
          error: "chat_turn_limit",
          maxTurnsPerChat: client.maxTurnsPerChat,
          message: "This chat reached its turn limit. Please start a new session or check in with support.",
        });
        return false;
      }
    }
    return true;
  }

  const adminAllowedOrigins = new Set(
    (process.env.BNA_ADMIN_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    const isAdminRoute = request.url.startsWith("/v1/admin");
    if (origin) {
      if (!isAdminRoute || adminAllowedOrigins.has(origin)) {
        reply.header("access-control-allow-origin", origin);
        reply.header("vary", "Origin");
        reply.header("access-control-allow-headers", "Authorization, Content-Type, X-Api-Key");
        reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
      }
    }
    if (request.method === "OPTIONS") {
      return reply.code(204).send();
    }
  });

  app.get("/health", async () => {
    const base = {
      ok: true,
      authEnabled: authenticator.enabled,
      stripeEnabled: Boolean(resolvedCfg.stripeReporter),
      usageStore: usageStore.backendName ?? "custom",
      controlPlane: resolvedCfg.controlPlaneStore?.backendName ?? "env",
      templates: listTemplates().map((t) => t.id),
      customTemplatesLoaded: Object.keys(resolvedCfg.customTemplates ?? {}).length,
      dynamicApiKeysLoaded: authenticator.dynamicKeyCount,
    };
    // Avoid exposing exact inference provider & model IDs on unauthenticated public /health when auth is enabled
    if (authenticator.enabled) return base;
    return {
      ...base,
      provider: resolvedCfg.provider.name,
      primaryModel: resolvedCfg.primaryModel,
      redTeamModel: resolvedCfg.redTeamModel,
      embeddingModel: resolvedCfg.embeddingProvider?.modelId ?? null,
    };
  });

  app.get("/dashboard", async (_request, reply) => {
    reply.type("text/html; charset=utf-8").send(renderDashboardHtml());
  });

  app.get("/playground", async (_request, reply) => {
    reply.type("text/html; charset=utf-8").send(renderPlaygroundHtml());
  });

  app.get("/embed", async (_request, reply) => {
    reply.type("text/html; charset=utf-8").send(renderEmbedPageHtml());
  });

  app.get("/widget/bna-chat.js", async (_request, reply) => {
    reply
      .header("access-control-allow-origin", "*")
      .header("cache-control", "public, max-age=300")
      .type("application/javascript; charset=utf-8")
      .send(renderChatWidgetJs());
  });

  app.get("/widget/v2/bna-chat.js", async (_request, reply) => {
    reply
      .header("access-control-allow-origin", "*")
      .header("cache-control", "public, max-age=31536000, immutable")
      .type("application/javascript; charset=utf-8")
      .send(renderChatWidgetV2Js());
  });

  app.get("/widget/manifest.json", async (_request, reply) => {
    reply
      .header("access-control-allow-origin", "*")
      .header("cache-control", "public, max-age=300")
      .send(buildWidgetManifest());
  });

  app.get("/v1/schema", async () => ({
    version: "v14",
    validationErrors: "Invalid request bodies return HTTP 400 JSON { error: 'invalid_request', details: string[] } before any SSE stream begins.",
    contracts: {
      ApprovedExcerpt: {
        revisionId: "string (required)",
        title: "string (required)",
        body: "string (required — NOT 'text')",
        url: "string (optional valid http/https URL)",
      },
      TriggerRule: {
        id: "string (1..64)",
        name: "string (1..120)",
        kind: "'keyword' | 'regex'",
        keywords: "string[] (for kind='keyword')",
        match: "'word' (default, Unicode word boundary) | 'substring'",
        pattern: "string (<=300 chars; linear-time RE2 engine — backreferences & lookarounds return 400 invalid_trigger_pattern)",
        severity: "'low' | 'medium' | 'high' | 'critical'",
        target: "'user' | 'reply' | 'both' (default 'both')",
      },
      TurnRequest: {
        templateId: "string (default 'saas-support')",
        userMessage: "string (required)",
        history: "Array<{ role: 'user'|'assistant', content: string }> (max 20)",
        chatSessionId: "string (optional random UUID; never send user IDs)",
        auditPolicy: "'strict_sync' | 'adaptive_triggers' | 'adaptive_embedding' | 'async_audit'",
        embeddingShadowMode: "boolean (optional)",
        traceId: "string (optional)",
        context: "{ approvedExcerpts?, capabilityFacts?, allowedUrls?, forbiddenPatterns?, policyRules?, triggers? }",
      },
      AuditRequest: {
        templateId: "string (default 'saas-support')",
        candidateReply: "string (required unless submissionText is provided)",
        submissionText: "string (optional input-only UGC moderation mode)",
        context: "{ userMessage?, approvedExcerpts?, capabilityFacts?, allowedUrls?, forbiddenPatterns?, policyRules?, triggers? }",
      },
      TriggerTestRequest: {
        templateId: "string (default 'edtech-socratic-coach')",
        samples: "Array<{ id?, userMessage?, candidateReply? }> (1..100 samples, $0 LLM cost)",
        context: "TurnContext (optional)",
      },
    },
  }));

  app.post("/v1/admin/reload-config", async (request, reply) => {
    if (!authenticateAdminHttp(request, reply)) return;
    const stats = await reloadControlPlane();
    return {
      ok: true,
      controlPlane: resolvedCfg.controlPlaneStore?.backendName ?? "env",
      lastReloadAt: lastControlPlaneReloadAt,
      ...stats,
    };
  });

  app.get("/v1/admin/usage", async (request, reply) => {
    if (!authenticateAdminHttp(request, reply)) return;
    const q = (request.query ?? {}) as Record<string, unknown>;
    const sinceTs = parseOptionalNumber(q.sinceTs);
    const untilTs = parseOptionalNumber(q.untilTs);
    const clientId = typeof q.clientId === "string" && q.clientId.trim() ? q.clientId.trim() : undefined;
    const limit = parseOptionalNumber(q.limit) ?? 50;

    return {
      summary: resolvedCfg.usageStore!.summarize({ sinceTs, untilTs, clientId }),
      recent: resolvedCfg.usageStore!.listRecent({ limit, clientId }),
    };
  });

  app.get("/v1/admin/triggers", async (request, reply) => {
    if (!authenticateAdminHttp(request, reply)) return;
    const q = (request.query ?? {}) as Record<string, unknown>;
    const sinceTs = parseOptionalNumber(q.sinceTs);
    const untilTs = parseOptionalNumber(q.untilTs);
    const clientId = typeof q.clientId === "string" && q.clientId.trim() ? q.clientId.trim() : undefined;
    const summary = resolvedCfg.usageStore!.summarize({ sinceTs, untilTs, clientId });
    return {
      zeroChatStorage: true,
      anonymousEndUsers: true,
      ephemeralActiveChats: resolvedCfg.chatStateStore?.size() ?? 0,
      pendingAsyncReviews: resolvedCfg.asyncReviewer?.getBufferedChatCount() ?? 0,
      totals: {
        turns: summary.totals.turns,
        terminatedChats: summary.totals.terminatedChats,
        skippedGreenTurns: summary.totals.skippedGreenTurns,
        asyncDelayedReviews: summary.totals.asyncDelayedReviews,
        cacheReadInputTokens: summary.totals.cacheReadInputTokens,
        cacheWriteInputTokens: summary.totals.cacheWriteInputTokens,
      },
      topTriggers: summary.topTriggers,
      topicClusters: resolvedCfg.topicClusterStore?.listTop(20) ?? [],
    };
  });

  app.get("/v1/admin/usage.csv", async (request, reply) => {
    if (!authenticateAdminHttp(request, reply)) return;
    const q = (request.query ?? {}) as Record<string, unknown>;
    const sinceTs = parseOptionalNumber(q.sinceTs);
    const untilTs = parseOptionalNumber(q.untilTs);
    const clientId = typeof q.clientId === "string" && q.clientId.trim() ? q.clientId.trim() : undefined;

    const csv = resolvedCfg.usageStore!.toCsv({ sinceTs, untilTs, clientId });
    reply
      .header("content-disposition", 'attachment; filename="brave-new-agent-usage.csv"')
      .type("text/csv; charset=utf-8")
      .send(csv);
  });

  app.get("/v1/templates", async (request, reply) => {
    const client = authenticateHttp(request, reply);
    if (!client) return;
    return {
      clientId: client.clientId,
      templates: listTemplates(resolvedCfg.customTemplates)
        .filter((t) => isTemplateAllowed(client.allowedTemplates, t.id))
        .map((t) => ({
          id: t.id,
          name: t.name,
          description: t.description,
          failClosed: t.failClosed,
          enforceUrlAllowlist: t.enforceUrlAllowlist,
        })),
    };
  });

  function enforceValidTriggers(
    triggers: Parameters<typeof validateCustomerTriggers>[0],
    reply: FastifyReply,
  ): boolean {
    const errors = validateCustomerTriggers(triggers);
    if (errors.length === 0) return true;
    const details = errors.map((e) => `trigger "${e.triggerId}": ${e.reason}`);
    reply.code(400).send({
      error: "invalid_trigger_pattern",
      message: `Invalid customer regex trigger(s): ${details.join("; ")}`,
      details,
    });
    return false;
  }

  app.post("/v1/triggers/test", async (request, reply) => {
    const client = authenticateHttp(request, reply);
    if (!client) return;
    if (!enforceRateLimit(client, reply)) return;

    const parsed = TriggerTestRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    if (!enforceValidTriggers(parsed.data.context?.triggers, reply)) return;
    const template = getTemplate(parsed.data.templateId, resolvedCfg.customTemplates);
    if (!template) {
      return reply.code(400).send({ error: "unknown_template", templateId: parsed.data.templateId });
    }
    if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
      return reply.code(403).send({ error: "template_not_allowed", templateId: template.id });
    }

    const results = parsed.data.samples.map((sample, idx) => {
      const ctx = parsed.data.context
        ? { ...parsed.data.context, userMessage: sample.userMessage || "(dry-run)" }
        : { userMessage: sample.userMessage || "(dry-run)" };
      const replyText = sample.candidateReply || "";
      const guardrail = replyText
        ? runDeterministicGuardrails(replyText, template, ctx)
        : { passed: true, triggers: [], details: [] };
      const statics = evaluateStaticTriggers(sample.userMessage, replyText, template, ctx);
      return {
        id: sample.id ?? `sample_${idx + 1}`,
        guardrailBlocked: !guardrail.passed,
        deterministicTriggers: guardrail.triggers,
        staticTriggers: statics.matches,
        highestSeverity: statics.highestSeverity ?? (guardrail.passed ? null : "high"),
      };
    });

    const triggeredCount = results.filter(
      (r) => r.guardrailBlocked || r.staticTriggers.length > 0,
    ).length;

    return {
      templateId: template.id,
      dryRun: true,
      llmCostUsd: 0,
      totalSamples: results.length,
      triggeredCount,
      results,
    };
  });

  app.post("/v1/audit", async (request, reply) => {
    const client = authenticateHttp(request, reply);
    if (!client) return;
    if (!enforceRateLimit(client, reply)) return;
    if (!enforceBudgetAndTurnCaps(client, undefined, reply)) return;

    const parsed = AuditRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    const template = getTemplate(parsed.data.templateId, resolvedCfg.customTemplates);
    if (!template) {
      return reply.code(400).send({ error: "unknown_template", templateId: parsed.data.templateId });
    }
    if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
      return reply.code(403).send({ error: "template_not_allowed", templateId: template.id });
    }
    if (!enforceValidTriggers(parsed.data.context?.triggers, reply)) return;
    return runAudit(resolvedCfg, parsed.data, template, client);
  });

  app.post("/v1/turn", async (request, reply) => {
    const client = authenticateHttp(request, reply);
    if (!client) return;
    if (!enforceRateLimit(client, reply)) return;

    const parsed = TurnRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    if (!enforceBudgetAndTurnCaps(client, parsed.data.chatSessionId, reply)) return;
    const template = getTemplate(parsed.data.templateId, resolvedCfg.customTemplates);
    if (!template) {
      return reply.code(400).send({ error: "unknown_template", templateId: parsed.data.templateId });
    }
    if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
      return reply.code(403).send({ error: "template_not_allowed", templateId: template.id });
    }
    if (!enforceValidTriggers(parsed.data.context?.triggers, reply)) return;
    return runTurn(resolvedCfg, parsed.data, template, client);
  });

  app.post("/v1/turn/stream", async (request, reply) => {
    const client = authenticateHttp(request, reply);
    if (!client) return;
    if (!enforceRateLimit(client, reply)) return;

    const parsed = TurnRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    if (!enforceBudgetAndTurnCaps(client, parsed.data.chatSessionId, reply)) return;
    const template = getTemplate(parsed.data.templateId, resolvedCfg.customTemplates);
    if (!template) {
      return reply.code(400).send({ error: "unknown_template", templateId: parsed.data.templateId });
    }
    if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
      return reply.code(403).send({ error: "template_not_allowed", templateId: template.id });
    }
    if (!enforceValidTriggers(parsed.data.context?.triggers, reply)) return;

    const origin = request.headers.origin;
    reply.hijack();
    const raw = reply.raw;
    const headers: Record<string, string> = {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    };
    if (origin) {
      headers["Access-Control-Allow-Origin"] = origin;
      headers["Vary"] = "Origin";
    }
    raw.writeHead(200, headers);
    raw.flushHeaders?.();

    let closed = false;
    raw.on("close", () => {
      if (!raw.writableEnded) closed = true;
    });

    const writeSse = (event: string, payload: unknown) => {
      if (closed || raw.writableEnded) return;
      raw.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    try {
      const response = await runTurn(resolvedCfg, parsed.data, template, client, {
        onStage: (stage, label, elapsedMs, detail) => {
          writeSse("stage", {
            event: "stage",
            stage,
            label,
            detail,
            ts: Date.now(),
            elapsedMs,
          });
        },
      });

      const chunks = chunkVerifiedText(response.finalReply, 4);
      for (let i = 0; i < chunks.length; i++) {
        if (closed) break;
        writeSse("delta", {
          event: "delta",
          text: chunks[i],
          index: i,
          ts: Date.now(),
        });
      }

      writeSse("done", {
        event: "done",
        response,
        ts: Date.now(),
      });
    } catch (err) {
      const now = Date.now();
      writeSse("error", {
        event: "error",
        error: "stream_failed",
        message: template.safeFallback,
        ts: now,
      });
      if (err instanceof Error) {
        app.log.error(`turn stream error: ${err.message}`);
      }
    } finally {
      if (!raw.writableEnded) raw.end();
    }
  });

  app.register(async (f) => {
    // @fastify/websocket v11: the handler receives the ws WebSocket directly.
    f.get("/ws", { websocket: true }, (socket, request) => {
      const send = (msg: ServerMessage) => socket.send(JSON.stringify(msg));
      const token = extractBearerToken(request.headers.authorization, request.headers["x-api-key"]);
      const client = authenticator.authenticate(token);
      if (!client) {
        send({ type: "error", message: "unauthorized" });
        socket.close(1008, "unauthorized");
        return;
      }

      const query = request.query as { template?: string } | undefined;
      const template = getTemplate(query?.template, resolvedCfg.customTemplates);
      if (!template) {
        send({ type: "error", message: `unknown template: ${query?.template}` });
        socket.close(1008, "unknown template");
        return;
      }
      if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
        send({ type: "error", message: `template not allowed: ${template.id}` });
        socket.close(1008, "template not allowed");
        return;
      }

      const session = new Session(resolvedCfg, send, template, undefined, client);
      app.log.info(`session ${session.id} connected (client=${client.clientId}, template=${template.id})`);

      socket.on("message", async (raw: Buffer) => {
        const rate = rateLimiter.check(client.clientId, client.rateLimitPerMinute);
        if (!rate.allowed) {
          send({ type: "error", message: `rate limited; retry in ${rate.retryAfterSec}s` });
          return;
        }
        try {
          const parsed = ClientMessage.parse(JSON.parse(raw.toString()));
          const triggerErrors = validateCustomerTriggers(parsed.context?.triggers);
          if (triggerErrors.length > 0) {
            send({
              type: "error",
              message: `invalid trigger pattern: ${triggerErrors.map((e) => `${e.triggerId} (${e.reason})`).join("; ")}`,
            });
            return;
          }
          await session.submitInput(parsed.content, parsed.context);
        } catch (err) {
          send({ type: "error", message: err instanceof Error ? err.message : "bad message" });
        }
      });

      socket.on("close", () => {
        session.close();
        app.log.info(`session ${session.id} closed`);
      });
    });
  });

  return app;
}
