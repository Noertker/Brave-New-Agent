import { buildServer } from "./app.js";
import { loadConfig } from "./config.js";

const cfg = loadConfig();
const app = await buildServer(cfg);
await app.listen({ port: cfg.port, host: "0.0.0.0" });
