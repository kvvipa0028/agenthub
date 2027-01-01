import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { buildServer } from "../../apps/server/src/app.js";
import { AgentHubService } from "../../apps/server/src/service.js";
import { loadCliConfig, writeSecretTokenFile } from "../../apps/cli/src/config.js";
import { runDoctor } from "../../apps/cli/src/doctor.js";
import { collectCodeState, renderRemoteOfflineCodeState } from "../../apps/cli/src/git.js";
import { createAgentHubMcpServer } from "../../apps/cli/src/mcp.js";

const ADMIN_TOKEN = "ahadm_e2e_root_token_0123456789abcdef";
const TOKEN_PEPPER = "pepper_e2e_secret_0123456789abcdef";

const cleanupDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

async function startLiveServer() {
  const dataDir = mkTmp("ah-live-srv-");
  const service = new AgentHubService({
    dataDir,
    adminToken: ADMIN_TOKEN,
    tokenPepper: TOKEN_PEPPER,
  });
  const app = buildServer(service);
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  const rootActor = service.authenticateBearer(`Bearer ${ADMIN_TOKEN}`);
  const codexKey = service.createApiKey(rootActor, {
    label: "codex-macbook",
    tool_name: "codex",
    device_name: "macbook",
    role: "agent",
  });
  const grokKey = service.createApiKey(rootActor, {
    label: "grokbuild-macbook",
    tool_name: "grok-build",
    device_name: "macbook",
    role: "agent",
  });
  return {
    dataDir,
    service,
    app,
    serverUrl: address,
    codexToken: codexKey.token,
    grokToken: grokKey.token,
  };
}

async function connectMcpClient(config: ReturnType<typeof loadCliConfig>) {
  const mcpServer = createAgentHubMcpServer(config);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcpServer.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await mcpServer.close();
    },
  };
}

function parseToolResult(res: Awaited<ReturnType<Client["callTool"]>>) {
  const content = res.content as { type: string; text?: string }[];
  const text = content[0]?.text ?? "{}";
  return { isError: Boolean(res.isError), json: JSON.parse(text) as Record<string, any> };
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("S1b MCP + CLI: 3-Tool Surface, E2E-03, E2E-07, E2E-17", () => {
  it("exposes strictly 3 V1.5 MCP tools and passes E2E-03 (multi-tool multi-project routing, dedup, immutability, bounds)", async () => {
    const srv = await startLiveServer();
    const fakeHome = mkTmp("ah-home-");
    const workspace = mkTmp("ah-work-");

    // Project Alpha (Git repo with origin)
    const repoAlpha = path.join(workspace, "repo-alpha");
    fs.mkdirSync(repoAlpha, { recursive: true });
    git(repoAlpha, ["init", "-q"]);
    git(repoAlpha, ["remote", "add", "origin", "https://github.com/example-org/proj-alpha.git"]);
    const alphaFile = path.join(repoAlpha, "report-alpha.md");
    fs.writeFileSync(alphaFile, "alpha v1 content\n");

    // Project Beta (Git repo with upstream preferred over origin)
    const repoBeta = path.join(workspace, "repo-beta");
    fs.mkdirSync(repoBeta, { recursive: true });
    git(repoBeta, ["init", "-q"]);
    git(repoBeta, ["remote", "add", "origin", "https://github.com/fork/wrong-name.git"]);
    git(repoBeta, ["remote", "add", "upstream", "git@github.com:org/proj-beta.git"]);
    const betaFile = path.join(repoBeta, "spec-beta.pdf");
    fs.writeFileSync(betaFile, Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a]));

    // Excluded dir (.ai-memory.toml server = "norecord")
    const excludedDir = path.join(workspace, "secret-downloads");
    fs.mkdirSync(excludedDir, { recursive: true });
    fs.writeFileSync(path.join(excludedDir, ".ai-memory.toml"), 'server = "norecord"\n');
    const excludedFile = path.join(excludedDir, "private.txt");
    fs.writeFileSync(excludedFile, "do not archive");

    // Unresolvable dir (no git, no .ai-memory.toml)
    const orphanDir = path.join(workspace, "orphan");
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanFile = path.join(orphanDir, "orphan.txt");
    fs.writeFileSync(orphanFile, "cannot resolve");

    // Out-of-bounds dir outside allowedRoots
    const outsideDir = mkTmp("ah-outside-");
    const outsideFile = path.join(outsideDir, "escape.txt");
    fs.writeFileSync(outsideFile, "outside");

    const codexCfg = loadCliConfig({
      homeDir: fakeHome,
      serverUrl: srv.serverUrl,
      token: srv.codexToken,
      deviceName: "macbook",
      allowedRoots: [workspace],
      downloadsDir: path.join(fakeHome, "dl-codex"),
    });
    const grokCfg = loadCliConfig({
      homeDir: fakeHome,
      serverUrl: srv.serverUrl,
      token: srv.grokToken,
      deviceName: "macbook",
      allowedRoots: [workspace],
      downloadsDir: path.join(fakeHome, "dl-grok"),
    });

    const codexMcp = await connectMcpClient(codexCfg);
    const grokMcp = await connectMcpClient(grokCfg);

    try {
      // Strictly 3 MCP tools (V1.5 §9)
      const listed = await codexMcp.client.listTools();
      expect(listed.tools.map((t) => t.name).sort()).toEqual([
        "archive_artifact",
        "check_code_state",
        "read_artifact",
      ]);

      // Alternating archive calls across 2 tools x 2 projects (E2E-03)
      const r1 = parseToolResult(
        await codexMcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: alphaFile, description: "Alpha 初版报告", idempotency_key: "shared-idem-0001" },
        }),
      );
      expect(r1.isError).toBe(false);
      expect(r1.json).toMatchObject({ ok: true, project: "proj-alpha", version: 1, deduplicated: false });

      // Different actor with same idempotency_key in another project MUST NOT collide
      const r2 = parseToolResult(
        await grokMcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: betaFile, description: "Beta 规格书 PDF", category: "spec", idempotency_key: "shared-idem-0001" },
        }),
      );
      expect(r2.isError).toBe(false);
      expect(r2.json).toMatchObject({ ok: true, project: "proj-beta", version: 1, deduplicated: false });

      // Duplicate submission of identical content registers ONLY ONCE (deduplicated: true, still v1)
      const r1Dup = parseToolResult(
        await grokMcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: alphaFile, description: "重复提交同一份内容" },
        }),
      );
      expect(r1Dup.isError).toBe(false);
      expect(r1Dup.json).toMatchObject({ ok: true, deduplicated: true, version: 1, artifact_id: r1.json.artifact_id });

      // Modified content appends immutable v2; v1 remains downloadable with exact v1 SHA-256
      const v1Sha = r1.json.sha256 as string;
      fs.writeFileSync(alphaFile, "alpha v2 revised content\n");
      const r1v2 = parseToolResult(
        await codexMcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: alphaFile, description: "Alpha 第二版报告" },
        }),
      );
      expect(r1v2.isError).toBe(false);
      expect(r1v2.json).toMatchObject({ ok: true, deduplicated: false, version: 2, artifact_id: r1.json.artifact_id });

      // Download v1 via read_artifact -> verifies immutability & never dumps file bytes into chat
      const dlV1 = parseToolResult(
        await grokMcp.client.callTool({
          name: "read_artifact",
          arguments: { action: "download", artifact_id: r1.json.artifact_id, version: 1 },
        }),
      );
      expect(dlV1.isError).toBe(false);
      expect(dlV1.json.trust_level).toBe("untrusted_data");
      expect(dlV1.json.data.sha256).toBe(v1Sha);
      expect(fs.readFileSync(dlV1.json.data.local_path, "utf8")).toBe("alpha v1 content\n");

      // Out-of-bounds, excluded, and unresolvable paths MUST be rejected
      const outRes = parseToolResult(
        await codexMcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: outsideFile, description: "越界测试" },
        }),
      );
      expect(outRes.isError).toBe(true);
      expect(outRes.json.code).toBe("PATH_OUT_OF_BOUNDS");

      const exclRes = parseToolResult(
        await codexMcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: excludedFile, description: "排除目录测试" },
        }),
      );
      expect(exclRes.isError).toBe(true);
      expect(exclRes.json.code).toBe("PROJECT_EXCLUDED");

      const orphanRes = parseToolResult(
        await codexMcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: orphanFile, description: "无法推导项目测试" },
        }),
      );
      expect(orphanRes.isError).toBe(true);
      expect(orphanRes.json.code).toBe("PROJECT_UNRESOLVED");
    } finally {
      await codexMcp.close();
      await grokMcp.close();
      await srv.app.close();
      srv.service.close();
    }
  });

  it("passes E2E-07 (offline archive fails explicitly with no offline queue and source file untouched)", async () => {
    const fakeHome = mkTmp("ah-off-home-");
    const repoDir = mkTmp("ah-off-repo-");
    git(repoDir, ["init", "-q"]);
    git(repoDir, ["remote", "add", "origin", "https://github.com/example-org/offline-proj.git"]);
    const file = path.join(repoDir, "draft.md");
    const originalContent = "important report untouched when offline\n";
    fs.writeFileSync(file, originalContent);

    const cfg = loadCliConfig({
      homeDir: fakeHome,
      serverUrl: "http://127.0.0.1:1", // unreachable
      token: "ahkey_dummy_offline_test_token_1234",
      timeoutMs: 1500,
    });
    const mcp = await connectMcpClient(cfg);
    try {
      const res = parseToolResult(
        await mcp.client.callTool({
          name: "archive_artifact",
          arguments: { local_path: file, description: "离线测试归档" },
        }),
      );
      expect(res.isError).toBe(true);
      expect(res.json.code).toBe("SERVER_OFFLINE");
      expect(res.json.message).toContain("离线");
      expect(fs.readFileSync(file, "utf8")).toBe(originalContent);
      expect(fs.existsSync(path.join(fakeHome, ".local", "share", "agenthub", "outbox"))).toBe(false);
    } finally {
      await mcp.close();
    }
  });

  it("passes E2E-17 (cloud drive swap: change ONLY docs_roots.main, refs & project identity & SHA-256 stay intact)", async () => {
    const srv = await startLiveServer();
    const fakeHome = mkTmp("ah-drive-home-");
    const driveA = mkTmp("ah-synology-drive-");
    const driveB = mkTmp("ah-dropbox-drive-");

    const projDirA = path.join(driveA, "Projects", "cluster");
    fs.mkdirSync(path.join(projDirA, "产物"), { recursive: true });
    fs.writeFileSync(path.join(projDirA, ".ai-memory.toml"), 'workspace = "default"\nproject = "demo-cluster"\n');
    const reportPathA = path.join(projDirA, "产物", "最终报告.pdf");
    const payload = Buffer.from("immutable-final-report-bytes-v1");
    fs.writeFileSync(reportPathA, payload);

    const cfgA = loadCliConfig({
      homeDir: fakeHome,
      serverUrl: srv.serverUrl,
      token: srv.codexToken,
      docsRoots: { main: driveA },
    });
    const mcpA = await connectMcpClient(cfgA);
    try {
      const resA = parseToolResult(
        await mcpA.client.callTool({
          name: "archive_artifact",
          arguments: {
            local_path: "main:Projects/cluster/产物/最终报告.pdf",
            description: "切换网盘前归档",
            category: "report",
          },
        }),
      );
      expect(resA.isError).toBe(false);
      expect(resA.json.project).toBe("demo-cluster");
      expect(resA.json.source_ref).toBe("main:Projects/cluster/产物/最终报告.pdf");
      // Must NOT leak cloud vendor path or absolute path
      expect(JSON.stringify(resA.json)).not.toContain(driveA);

      // Copy Projects/ to second cloud drive & swap ONLY docs_roots.main
      fs.cpSync(path.join(driveA, "Projects"), path.join(driveB, "Projects"), { recursive: true });

      const cfgB = loadCliConfig({
        homeDir: fakeHome,
        serverUrl: srv.serverUrl,
        token: srv.grokToken,
        docsRoots: { main: driveB },
      });
      const mcpB = await connectMcpClient(cfgB);
      try {
        const resB = parseToolResult(
          await mcpB.client.callTool({
            name: "archive_artifact",
            arguments: {
              local_path: "main:Projects/cluster/产物/最终报告.pdf",
              description: "切换网盘后复核归档",
            },
          }),
        );
        expect(resB.isError).toBe(false);
        expect(resB.json.project).toBe("demo-cluster");
        expect(resB.json.deduplicated).toBe(true);
        expect(resB.json.artifact_id).toBe(resA.json.artifact_id);
        expect(resB.json.sha256).toBe(crypto.createHash("sha256").update(payload).digest("hex"));
      } finally {
        await mcpB.close();
      }
    } finally {
      await mcpA.close();
      await srv.app.close();
      srv.service.close();
    }
  });
});

describe("S1b CodeState (E2E-04) & Doctor diagnostics", () => {
  it("passes E2E-04: accurately detects clean/pushed, uncommitted, unpushed, recoverable commit, and offline states", async () => {
    const srv = await startLiveServer();
    const fakeHome = mkTmp("ah-git-home-");
    const bareOrigin = mkTmp("ah-bare-origin-");
    const cloneDir = mkTmp("ah-clone-work-");
    const receiverClone = mkTmp("ah-receiver-");

    // Set up real bare origin and pushed main branch
    git(bareOrigin, ["init", "--bare", "-q"]);
    git(cloneDir, ["init", "-q", "-b", "main"]);
    git(cloneDir, ["remote", "add", "origin", bareOrigin]);
    fs.writeFileSync(path.join(cloneDir, "app.ts"), "export const v = 1;\n");
    git(cloneDir, ["add", "app.ts"]);
    git(cloneDir, ["commit", "-q", "-m", "initial"]);
    git(cloneDir, ["push", "-q", "-u", "origin", "main"]);
    const pushedSha = git(cloneDir, ["rev-parse", "HEAD"]);

    const cfg = loadCliConfig({
      homeDir: fakeHome,
      serverUrl: srv.serverUrl,
      token: srv.codexToken,
      deviceName: "macbook",
    });
    const mcp = await connectMcpClient(cfg);

    try {
      // 1) Clean + pushed
      const s1 = parseToolResult(
        await mcp.client.callTool({ name: "check_code_state", arguments: { repo_path: cloneDir } }),
      );
      expect(s1.isError).toBe(false);
      expect(s1.json).toMatchObject({
        recoverable_status: "confirmed",
        recoverable_sha: pushedSha,
        uncommitted: "no",
        unpushed: "no",
        recorded: true,
      });

      // 2) Uncommitted modification (working tree dirty, nothing unpushed)
      fs.writeFileSync(path.join(cloneDir, "app.ts"), "export const v = 2;\n");
      const s2 = parseToolResult(
        await mcp.client.callTool({ name: "check_code_state", arguments: { repo_path: cloneDir } }),
      );
      expect(s2.json).toMatchObject({
        recoverable_status: "confirmed",
        recoverable_sha: pushedSha,
        uncommitted: "yes",
        unpushed: "no",
      });

      // 3) Clean working tree + local unpushed commit -> recoverable_sha MUST stay at pushedSha!
      git(cloneDir, ["add", "app.ts"]);
      git(cloneDir, ["commit", "-q", "-m", "local unpushed commit"]);
      const localHead = git(cloneDir, ["rev-parse", "HEAD"]);
      expect(localHead).not.toBe(pushedSha);

      const s3 = parseToolResult(
        await mcp.client.callTool({ name: "check_code_state", arguments: { repo_path: cloneDir } }),
      );
      expect(s3.json).toMatchObject({
        recoverable_status: "confirmed",
        recoverable_sha: pushedSha,
        head_sha: localHead,
        uncommitted: "no",
        unpushed: "yes",
      });

      // Verify receiving device can actually fetch & checkout `recoverable_sha` from origin
      execFileSync("git", ["clone", "-q", bareOrigin, receiverClone]);
      const fetchedSha = git(receiverClone, ["rev-parse", s3.json.recoverable_sha]);
      expect(fetchedSha).toBe(pushedSha);

      // 4) Offline origin & offline source device show "unknown"
      const offlineState = collectCodeState(cloneDir, { deviceName: "macbook", simulateOriginOffline: true });
      expect(offlineState.recoverable_status).toBe("unconfirmed");
      expect(offlineState.recoverable_sha).toBeNull();
      expect(offlineState.unpushed).toBe("unknown");

      const remoteOffline = renderRemoteOfflineCodeState({
        project: s3.json.project,
        repo_remote: s3.json.repo_remote,
        branch: s3.json.branch,
        recoverable_status: "confirmed",
        recoverable_sha: pushedSha,
        uncommitted: "no",
        unpushed: "yes",
        device_name: "macbook",
        observed_at: s3.json.observed_at,
      });
      expect(remoteOffline.uncommitted).toBe("unknown");
      expect(remoteOffline.unpushed).toBe("unknown");
      expect(remoteOffline.handoff_markdown).toContain("源设备有未提交改动**：未知");
      expect(remoteOffline.handoff_markdown).toContain("源设备有未推送提交**：未知");
    } finally {
      await mcp.close();
      await srv.app.close();
      srv.service.close();
    }
  });

  it("doctor detects stray .git inside docs_roots, missing .ai-memory.toml, and loose token permissions", async () => {
    const fakeHome = mkTmp("ah-doc-home-");
    const docsRoot = path.join(fakeHome, "Drive");
    const configRepo = path.join(fakeHome, "agenthub-config");
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".cursor", "rules"), { recursive: true });
    fs.mkdirSync(path.join(docsRoot, "Projects", "cluster", ".git"), { recursive: true });
    fs.mkdirSync(path.join(configRepo, "rules"), { recursive: true });

    fs.writeFileSync(path.join(fakeHome, ".codex", "AGENTS.md"), "agenthub-protocol-rev: 2027.01-1\n");
    fs.writeFileSync(path.join(fakeHome, ".cursor", "rules", "agenthub-protocol.mdc"), "agenthub-protocol-rev: 2027.01-1\n");
    fs.writeFileSync(path.join(fakeHome, ".codex", "hooks.json"), '{"ai-memory":true}');
    fs.writeFileSync(path.join(fakeHome, ".cursor", "hooks.json"), '{"ai-memory":true}');
    fs.writeFileSync(path.join(fakeHome, ".codex", "config.toml"), '[mcp_servers.ai-memory]\n[mcp_servers.agenthub]\n');
    fs.writeFileSync(path.join(fakeHome, ".cursor", "mcp.json"), '{"mcpServers":{"ai-memory":{},"agenthub":{}}}');
    fs.writeFileSync(path.join(configRepo, "rules", "agenthub-protocol.md"), "agenthub-protocol-rev: 2027.01-1\n");
    fs.writeFileSync(
      path.join(configRepo, "projects.yaml"),
      "record: all\ndocuments:\n  - root: main\n    path: Projects/cluster\n    project: demo-cluster\n",
    );

    const tokenFile = path.join(fakeHome, ".local", "share", "agenthub", "api.token");
    writeSecretTokenFile(tokenFile, "ahkey_test_1234567890abcdef");
    fs.chmodSync(tokenFile, 0o644); // intentionally insecure

    const cfg = loadCliConfig({
      homeDir: fakeHome,
      configRepoDir: configRepo,
      tokenFilePath: tokenFile,
      docsRoots: { main: docsRoot },
    });

    const report = await runDoctor(cfg, { skipRemoteProbes: true });
    const docsCheck = report.checks.find((c) => c.id === "docs_roots");
    const hooksCheck = report.checks.find((c) => c.id === "hooks_and_mcp");
    expect(docsCheck?.status).toBe("fail"); // stray .git inside cloud sync dir!
    expect((docsCheck?.details as any).stray_git_dirs.length).toBe(1);
    expect((docsCheck?.details as any).missing_doc_markers.length).toBe(1);
    expect(hooksCheck?.status).toBe("warn"); // 0644 token file flagged!
  });
});
