import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHomePath, parseLocalYaml, type LocalAgentHubConfigYaml } from "@agenthub/contracts";

export type CliRuntimeConfig = {
  homeDir: string;
  localConfigPath: string;
  serverUrl: string;
  aiMemoryUrl: string;
  deviceName: string;
  configRepoDir: string | null;
  tokenFilePath: string;
  token: string | null;
  nasSshHost: string | null;
  nasSshPort: string;
  docsRoots: Record<string, string>;
  allowedRoots: string[];
  downloadsDir: string;
  timeoutMs: number;
};

export function loadCliConfig(overrides?: {
  homeDir?: string;
  localConfigPath?: string;
  serverUrl?: string;
  aiMemoryUrl?: string;
  deviceName?: string;
  configRepoDir?: string;
  token?: string;
  tokenFilePath?: string;
  docsRoots?: Record<string, string>;
  allowedRoots?: string[];
  downloadsDir?: string;
  timeoutMs?: number;
}): CliRuntimeConfig {
  const homeDir = overrides?.homeDir ?? os.homedir();
  const localConfigPath =
    overrides?.localConfigPath ??
    process.env.AGENTHUB_LOCAL_CONFIG ??
    path.join(homeDir, ".config", "agenthub", "local.yaml");

  let parsed: LocalAgentHubConfigYaml = {
    docs_roots: {},
    allowed_roots: [],
  };

  if (fs.existsSync(localConfigPath)) {
    parsed = parseLocalYaml(fs.readFileSync(localConfigPath, "utf8"));
  }

  const tokenFilePath = expandHomePath(
    overrides?.tokenFilePath ??
      process.env.AGENTHUB_TOKEN_FILE ??
      parsed.key_file ??
      path.join(homeDir, ".local", "share", "agenthub", "api.token"),
    homeDir,
  );

  let token: string | null =
    overrides?.token ?? process.env.AGENTHUB_API_TOKEN ?? null;
  if (!token && fs.existsSync(tokenFilePath)) {
    const raw = fs.readFileSync(tokenFilePath, "utf8").trim();
    if (raw) token = raw;
  }

  const docsRoots: Record<string, string> = {};
  for (const [k, v] of Object.entries(overrides?.docsRoots ?? parsed.docs_roots)) {
    docsRoots[k] = expandHomePath(v, homeDir);
  }

  const allowedRoots = (overrides?.allowedRoots ?? parsed.allowed_roots).map((r) =>
    expandHomePath(r, homeDir),
  );

  const serverUrl = (
    overrides?.serverUrl ??
    process.env.AGENTHUB_SERVER_URL ??
    parsed.server_url ??
    "http://127.0.0.1:8787"
  ).replace(/\/+$/, "");

  const aiMemoryUrl = (
    overrides?.aiMemoryUrl ??
    process.env.AI_MEMORY_SERVER_URL ??
    parsed.ai_memory_url ??
    "http://127.0.0.1:49374"
  ).replace(/\/+$/, "");

  const nasSshHost =
    process.env.AGENTHUB_NAS_SSH_HOST ?? parsed.nas_ssh_host ?? null;
  const nasSshPort =
    process.env.AGENTHUB_NAS_SSH_PORT ?? parsed.nas_ssh_port ?? "22";

  const configRepoDir =
    overrides?.configRepoDir ??
    process.env.AGENTHUB_CONFIG_REPO ??
    (parsed.config_repo ? expandHomePath(parsed.config_repo, homeDir) : null);

  const downloadsDir = expandHomePath(
    overrides?.downloadsDir ??
      process.env.AGENTHUB_DOWNLOADS_DIR ??
      path.join(homeDir, ".local", "share", "agenthub", "downloads"),
    homeDir,
  );

  return {
    homeDir,
    localConfigPath,
    serverUrl,
    aiMemoryUrl,
    deviceName: overrides?.deviceName ?? process.env.AGENTHUB_DEVICE_NAME ?? parsed.device_name ?? os.hostname(),
    configRepoDir,
    tokenFilePath,
    token,
    nasSshHost,
    nasSshPort,
    docsRoots,
    allowedRoots,
    downloadsDir,
    timeoutMs: overrides?.timeoutMs ?? Number(process.env.AGENTHUB_TIMEOUT_MS || "15000"),
  };
}

export function writeSecretTokenFile(filePath: string, token: string): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
  fs.writeFileSync(filePath, `${token.trim()}\n`, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}
