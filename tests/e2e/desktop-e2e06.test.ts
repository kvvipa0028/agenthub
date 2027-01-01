import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/server/src/app.js";
import { AgentHubService } from "../../apps/server/src/service.js";
import { ArchiveClient } from "../../apps/cli/src/client.js";
import { loadCliConfig } from "../../apps/cli/src/config.js";

const ROOT_TOKEN = "ahadm_e2e06_root_token_0123456789abcdef";
const TOKEN_PEPPER = "pepper_e2e06_secret_0123456789abcdef";
const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("S1c Desktop E2E-06: Manage exclude, keys, upload, backup without CLI & server survives desktop exit", () => {
  it("completes full desktop admin workflow with revocable admin key while NAS root token stays off laptop", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-e2e06-srv-"));
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-e2e06-work-"));
    cleanupDirs.push(dataDir, workDir);

    const service = new AgentHubService({ dataDir, adminToken: ROOT_TOKEN, tokenPepper: TOKEN_PEPPER });
    const app = buildServer(service);
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });

    try {
      // 1. Issue a revocable `desktop-macbook` admin key (NOT root token)
      const rootActor = service.authenticateBearer(`Bearer ${ROOT_TOKEN}`);
      const desktopKey = service.createApiKey(rootActor, {
        label: "desktop-macbook",
        tool_name: "desktop",
        device_name: "macbook",
        role: "admin",
      });

      const desktopClient = new ArchiveClient(
        loadCliConfig({
          homeDir: workDir,
          serverUrl,
          token: desktopKey.token,
          deviceName: "macbook",
        }),
      );

      // 2. Upload artifact via desktop workflow & verify SHA-256 download
      const sampleFile = path.join(workDir, "s1c-report.pdf");
      const content = Buffer.from("%PDF-1.7 desktop drag-drop archive check\n");
      fs.writeFileSync(sampleFile, content);
      const uploaded = await desktopClient.archiveFile({
        realFilePath: sampleFile,
        projectSlug: "demo-cluster",
        gitRemote: null,
        docsRef: null,
        sourceRef: "main:Projects/cluster/产物/s1c-report.pdf",
        logicalName: "s1c-report.pdf",
        description: "桌面端拖拽上传测试",
        category: "report",
      });
      expect(uploaded.version.version).toBe(1);

      const dl = await desktopClient.downloadArtifact({
        artifactId: uploaded.artifact.id,
        version: 1,
        destinationDir: path.join(workDir, "downloads"),
      });
      expect(dl.sha256).toBe(crypto.createHash("sha256").update(content).digest("hex"));

      // 3. Issue a new agent key from Desktop UI & verify it works, then revoke it from Desktop UI
      const created = (await desktopClient.adminCreateKey({
        label: "omp-macbook",
        tool_name: "omp",
        device_name: "macbook",
        role: "agent",
      })) as { key: { id: string; label: string }; token: string };

      const ompClient = new ArchiveClient(
        loadCliConfig({ homeDir: workDir, serverUrl, token: created.token, deviceName: "macbook" }),
      );
      expect((await ompClient.whoami()).label).toBe("omp-macbook");

      // Agent key cannot manage keys
      await expect(ompClient.adminListKeys()).rejects.toThrow();

      await desktopClient.adminRevokeKey(created.key.id);
      await expect(ompClient.whoami()).rejects.toThrow();

      // 4. Exclude project from Desktop UI -> subsequent archive to excluded project is denied; restore -> allowed
      await desktopClient.adminUpsertProject({ slug: "demo-cluster", excluded: true });
      const sampleV2 = path.join(workDir, "s1c-report-v2.pdf");
      fs.writeFileSync(sampleV2, Buffer.from("%PDF-1.7 v2 while excluded"));
      await expect(
        desktopClient.archiveFile({
          realFilePath: sampleV2,
          projectSlug: "demo-cluster",
          gitRemote: null,
          docsRef: null,
          sourceRef: null,
          logicalName: "s1c-report.pdf",
          description: "排除后应拒绝",
        }),
      ).rejects.toThrow(/排除/);

      await desktopClient.adminUpsertProject({ slug: "demo-cluster", excluded: false });
      const afterRestore = await desktopClient.archiveFile({
        realFilePath: sampleV2,
        projectSlug: "demo-cluster",
        gitRemote: null,
        docsRef: null,
        sourceRef: null,
        logicalName: "s1c-report.pdf",
        description: "恢复后归档 v2",
      });
      expect(afterRestore.version.version).toBe(2);

      // 5. Trigger online NAS backup directly from Desktop UI
      const backup = (await desktopClient.adminTriggerBackup(14)) as { artifact_version_count: number };
      expect(backup.artifact_version_count).toBe(2);

      // 6. Desktop client "exits" (no persistent server coupling); Archive Server stays healthy & serving
      const health = await fetch(`${serverUrl}/health`);
      expect(health.ok).toBe(true);
      const healthBody = (await health.json()) as { sqlite?: string };
      expect(healthBody.sqlite).toBe("ok");
    } finally {
      await app.close();
      service.close();
    }
  });
});
