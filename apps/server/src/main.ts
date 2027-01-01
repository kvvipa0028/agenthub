import path from "node:path";
import { buildServer } from "./app.js";
import { AgentHubService } from "./service.js";

const dataDir = process.env.AGENTHUB_DATA_DIR || path.resolve("data");
const host = process.env.AGENTHUB_BIND || "127.0.0.1";
const port = Number(process.env.AGENTHUB_PORT || "8787");
const adminToken = process.env.AGENTHUB_ADMIN_TOKEN || "";
const tokenPepper = process.env.AGENTHUB_TOKEN_PEPPER || "";
const maxArtifactBytes = Number(process.env.AGENTHUB_MAX_ARTIFACT_BYTES || String(256 * 1024 * 1024));

if (!adminToken || adminToken.length < 16) {
  console.error("FATAL: AGENTHUB_ADMIN_TOKEN 未设置或长度不足 16 位");
  process.exit(1);
}
if (!tokenPepper || tokenPepper.length < 16) {
  console.error("FATAL: AGENTHUB_TOKEN_PEPPER 未设置或长度不足 16 位");
  process.exit(1);
}

const service = new AgentHubService({
  dataDir,
  adminToken,
  tokenPepper,
  maxArtifactBytes,
});

const app = buildServer(service, { logger: true });

const sweepTimer = setInterval(() => {
  service.sweepExpiredUploads().catch((err) => {
    app.log.error({ err }, "Failed to sweep expired uploads");
  });
}, 10 * 60 * 1000);
sweepTimer.unref();

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "Shutting down AgentHub Archive Server");
  clearInterval(sweepTimer);
  try {
    await app.close();
  } finally {
    service.close();
  }
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

try {
  await app.listen({ host, port });
  app.log.info({ host, port, dataDir }, "AgentHub V1.5 Archive Server listening");
} catch (error) {
  app.log.error(error);
  service.close();
  process.exit(1);
}
