import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/server/src/app.js";
import { AgentHubService } from "../../apps/server/src/service.js";
import { loadCliConfig } from "../../apps/cli/src/config.js";
import {
  archiveFromInbox,
  exportWebBrief,
  inboxDirFor,
  listInboxFiles,
  scrubSecretsForExport,
  type WebClientTarget,
} from "../../apps/cli/src/s2-web.js";

const ROOT_TOKEN = "ahadm_s2_root_token_0123456789abcdef";
const TOKEN_PEPPER = "pepper_s2_secret_0123456789abcdef";
const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("S2 Cloud Web Clients (E2E-10): Manual Brief Export, Secret Scrubbing, Capability Labels & Inbox Archive", () => {
  it("exports scrubbed briefs with honest capability annotations for ChatGPT/Gemini/Grok web and archives inbox outputs", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ah-s2-srv-"));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ah-s2-home-"));
    cleanupDirs.push(dataDir, fakeHome);

    const service = new AgentHubService({ dataDir, adminToken: ROOT_TOKEN, tokenPepper: TOKEN_PEPPER });
    const app = buildServer(service);
    const serverUrl = await app.listen({ host: "127.0.0.1", port: 0 });

    // Lightweight mock ai-memory server returning a handoff containing an accidental secret to verify scrubbing
    const mockAim = http.createServer((req, res) => {
      if (req.url === "/mcp" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    handoffs: [
                      {
                        id: "h-1",
                        state: "open",
                        from_agent: "codex",
                        created_at: "2027-01-02T00:00:00Z",
                        summary: "已完成散热分析，注意切勿泄露 aim_1234567890abcdef 或 密码是 Hunter2Secret。",
                        next_steps: ["补充降噪曲线"],
                      },
                    ],
                  }),
                },
              ],
            },
          }),
        );
        return;
      }
      if (req.url?.startsWith("/api/v1/search")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([{ title: "温控基线", snippet: "阈值 75C，含测试令牌 ahkey_abcdef12345678" }]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => mockAim.listen(0, "127.0.0.1", resolve));
    const aimPort = (mockAim.address() as { port: number }).port;

    try {
      const rootActor = service.authenticateBearer(`Bearer ${ROOT_TOKEN}`);
      const cliKey = service.createApiKey(rootActor, {
        label: "cli-s2",
        tool_name: "cli",
        device_name: "macbook",
        role: "agent",
      });

      const cfg = loadCliConfig({
        homeDir: fakeHome,
        serverUrl,
        aiMemoryUrl: `http://127.0.0.1:${aimPort}`,
        token: cliKey.token,
        deviceName: "macbook",
      });

      // V1.5 §12.2: Gemini Web MUST reject company project briefs
      await expect(
        exportWebBrief(cfg, {
          project: "demo-cluster",
          target: "gemini-web",
          scope: "company",
          aiMemoryToken: "aim_dummy_test_tok",
        }),
      ).rejects.toThrow(/Gemini 网页版/);

      // E2E-10: Run export -> verify scrubbing + capability labels -> inbox archive for ALL 3 web targets
      const targets: WebClientTarget[] = ["chatgpt-web", "gemini-web", "grok-web"];
      for (const target of targets) {
        const exported = await exportWebBrief(cfg, {
          project: "demo-cluster",
          target,
          scope: "personal",
          aiMemoryToken: "aim_dummy_test_tok",
        });

        expect(fs.existsSync(exported.export_path)).toBe(true);
        expect(fs.statSync(exported.export_path).mode & 0o777).toBe(0o600);
        // Secret scrubbing MUST strip aim_ / ahkey_ / Chinese password
        expect(exported.redacted_count).toBeGreaterThanOrEqual(3);
        expect(exported.markdown).not.toContain("aim_1234567890abcdef");
        expect(exported.markdown).not.toContain("ahkey_abcdef12345678");
        expect(exported.markdown).not.toContain("Hunter2Secret");
        expect(exported.markdown).toContain("[REDACTED:export-guard]");
        // Capability annotations MUST be present
        expect(exported.markdown).toContain("能力边界声明");
        expect(exported.markdown).toContain("本网页版不支持");

        // Simulate user saving web output into inbox/ and archiving into project
        const inboxFile = path.join(inboxDirFor(cfg), `result-${target}.md`);
        const webOutput = `# ${target} 输出结论\n\n建议将风扇阈值设为 72°C。\n`;
        fs.writeFileSync(inboxFile, webOutput);
        expect(listInboxFiles(cfg).some((f) => f.name === `result-${target}.md`)).toBe(true);

        const archived = await archiveFromInbox(cfg, {
          filePath: `result-${target}.md`,
          project: "demo-cluster",
          source: target,
          description: `来自 ${target} 的温控评审结论`,
          moveToProcessed: true,
        });
        expect(archived.ok).toBe(true);
        expect(archived.project).toBe("demo-cluster");
        expect(archived.sha256).toBe(crypto.createHash("sha256").update(webOutput, "utf8").digest("hex"));
        expect(archived.moved_to && fs.existsSync(archived.moved_to)).toBe(true);
      }

      // Direct unit check on scrubSecretsForExport
      const s = scrubSecretsForExport("token Bearer abcdefghijklmnop and sk-proj-1234567890abcdefghij");
      expect(s.redactedCount).toBe(2);
      expect(s.scrubbed).not.toContain("sk-proj-");
    } finally {
      mockAim.close();
      await app.close();
      service.close();
    }
  });
});
