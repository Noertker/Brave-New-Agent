import websocket from "@fastify/websocket";
import { ClientMessage, type ServerMessage } from "@bna/shared";
import Fastify from "fastify";
import { loadConfig } from "./config.js";
import { Session } from "./session.js";

const cfg = loadConfig();
const app = Fastify({ logger: true });

await app.register(websocket);

app.get("/health", async () => ({ ok: true, provider: cfg.provider.name }));

app.register(async (f) => {
  // @fastify/websocket v11: the handler receives the ws WebSocket directly.
  f.get("/ws", { websocket: true }, (socket) => {
    const send = (msg: ServerMessage) => socket.send(JSON.stringify(msg));
    const session = new Session(cfg, send);
    app.log.info(`session ${session.id} connected`);

    socket.on("message", async (raw: Buffer) => {
      try {
        const parsed = ClientMessage.parse(JSON.parse(raw.toString()));
        await session.submitInput(parsed.content);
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

await app.listen({ port: cfg.port, host: "0.0.0.0" });
