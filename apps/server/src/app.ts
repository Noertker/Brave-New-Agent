import websocket from "@fastify/websocket";
import {
  AuditRequest,
  ClientMessage,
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
import { chunkVerifiedText, runAudit, runTurn } from "./pipeline.js";
import { renderPlaygroundHtml } from "./playground.js";
import { AnonymousTopicClusterStore } from "./router/topic-clusters.js";
import { Session } from "./session.js";
import { renderChatWidgetJs, renderEmbedPageHtml } from "./widget.js";

function parseOptionalNumber(raw: unknown): number | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

export async function buildServer(cfg: Config, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? true, bodyLimit: 256 * 1024 });
  await app.register(websocket);

  const usageStore = cfg.usageStore ?? new JsonlUsageStore();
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

  const resolvedCfg: Config = {
    ...cfg,
    usageStore,
    chatStateStore,
    topicClusterStore,
    asyncReviewer,
  };

  app.addHook("onClose", async () => {
    await asyncReviewer.shutdown();
  });

  const authenticator = new ApiKeyAuthenticator(
    resolvedCfg.auth ?? { apiKeys: [], allowUnauthenticated: true },
  );
  const rateLimiter = new ClientRateLimiter();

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
      reply.code(429).send({ error: "rate_limited", retryAfterSec: check.retryAfterSec });
      return false;
    }
    return true;
  }

  app.addHook("onRequest", async (request, reply) => {
    const origin = request.headers.origin;
    if (origin) {
      reply.header("access-control-allow-origin", origin);
      reply.header("vary", "Origin");
      reply.header("access-control-allow-headers", "Authorization, Content-Type, X-Api-Key");
      reply.header("access-control-allow-methods", "GET, POST, OPTIONS");
    }
    if (request.method === "OPTIONS") {
      return reply.code(204).send();
    }
  });

  app.get("/health", async () => ({
    ok: true,
    provider: resolvedCfg.provider.name,
    primaryModel: resolvedCfg.primaryModel,
    redTeamModel: resolvedCfg.redTeamModel,
    embeddingModel: resolvedCfg.embeddingProvider?.modelId ?? null,
    authEnabled: authenticator.enabled,
    stripeEnabled: Boolean(resolvedCfg.stripeReporter),
    templates: listTemplates().map((t) => t.id),
  }));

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
      templates: listTemplates()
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

  app.post("/v1/audit", async (request, reply) => {
    const client = authenticateHttp(request, reply);
    if (!client) return;
    if (!enforceRateLimit(client, reply)) return;

    const parsed = AuditRequest.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: "invalid_request",
        details: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      });
    }
    const template = getTemplate(parsed.data.templateId);
    if (!template) {
      return reply.code(400).send({ error: "unknown_template", templateId: parsed.data.templateId });
    }
    if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
      return reply.code(403).send({ error: "template_not_allowed", templateId: template.id });
    }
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
    const template = getTemplate(parsed.data.templateId);
    if (!template) {
      return reply.code(400).send({ error: "unknown_template", templateId: parsed.data.templateId });
    }
    if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
      return reply.code(403).send({ error: "template_not_allowed", templateId: template.id });
    }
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
    const template = getTemplate(parsed.data.templateId);
    if (!template) {
      return reply.code(400).send({ error: "unknown_template", templateId: parsed.data.templateId });
    }
    if (!isTemplateAllowed(client.allowedTemplates, template.id)) {
      return reply.code(403).send({ error: "template_not_allowed", templateId: template.id });
    }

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
      const template = getTemplate(query?.template);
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
