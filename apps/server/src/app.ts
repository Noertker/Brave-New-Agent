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
import type { Config } from "./config.js";
import { runAudit, runTurn } from "./pipeline.js";
import { Session } from "./session.js";

export async function buildServer(cfg: Config, opts: { logger?: boolean } = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ?? true, bodyLimit: 256 * 1024 });
  await app.register(websocket);

  const authenticator = new ApiKeyAuthenticator(
    cfg.auth ?? { apiKeys: [], allowUnauthenticated: true },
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

  function enforceRateLimit(client: AuthenticatedClient, reply: FastifyReply): boolean {
    const check = rateLimiter.check(client.clientId, client.rateLimitPerMinute);
    if (!check.allowed) {
      reply.header("Retry-After", String(check.retryAfterSec));
      reply.code(429).send({ error: "rate_limited", retryAfterSec: check.retryAfterSec });
      return false;
    }
    return true;
  }

  app.get("/health", async () => ({
    ok: true,
    provider: cfg.provider.name,
    authEnabled: authenticator.enabled,
    templates: listTemplates().map((t) => t.id),
  }));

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
    return runAudit(cfg, parsed.data, template, client.clientId);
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
    return runTurn(cfg, parsed.data, template, client.clientId);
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

      const session = new Session(cfg, send, template, undefined, client.clientId);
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
