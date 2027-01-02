import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadCliConfig } from "../../apps/cli/src/config.js";
import { runDoctor } from "../../apps/cli/src/doctor.js";
import {
  hardenTeamAi,
  inspectTeamAi,
  normalizeToTeamAiAgentId,
  runTeamAiDoctor,
  runTeamAiPull,
  sanitizeGitRemoteUrl,
  syncProtocolToTeamAi,
  updateTeamAiAgents,
} from "../../apps/cli/src/teamai.js";

function makeTempFixture(): { home: string; teamRepo: string; configRepo: string; mockBin: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agenthub-teamai-test-"));
  const teamaiHome = path.join(home, ".teamai");
  const teamRepo = path.join(teamaiHome, "team-repo");
  const configRepo = path.join(home, ".config", "agenthub", "config-repo");

  fs.mkdirSync(path.join(teamRepo, "rules"), { recursive: true });
  fs.mkdirSync(path.join(teamRepo, "skills"), { recursive: true });
  fs.mkdirSync(path.join(configRepo, "rules"), { recursive: true });

  fs.writeFileSync(
    path.join(teamaiHome, "config.yaml"),
    [
      "repo:",
      `  localPath: ${teamRepo}`,
      "  remote: https://x-access-token:gho_secret_token_should_never_leak@github.com/example/team-repo.git",
      "username: demo",
      "scope: user",
      "enabledAgents:",
      "  - codex",
      "  - cursor",
      "disabledAgents: []",
      "",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    path.join(teamRepo, "teamai.yaml"),
    [
      "team: demo-team",
      "repo: https://github.com/example/team-repo.git",
      "provider: github",
      "sharing:",
      "  rules:",
      "    enforced: []",
      "  docs:",
      "    localDir: ~/.teamai/docs",
      "  env:",
      "    injectShellProfile: true",
      "",
    ].join("\n"),
    "utf8",
  );

  fs.writeFileSync(
    path.join(configRepo, "rules", "agenthub-protocol.md"),
    [
      "---",
      "description: AgentHub V1.5 protocol",
      "alwaysApply: true",
      "---",
      "agenthub-protocol-rev: 2027.01-1",
      "",
      "## AgentHub 全局工作协议",
      "1. 新聊天首轮查交接。",
      "",
    ].join("\n"),
    "utf8",
  );

  // Mock executable `teamai` binary for deterministic offline tests
  const mockBin = path.join(home, ".local", "bin", "teamai");
  fs.mkdirSync(path.dirname(mockBin), { recursive: true });
  fs.writeFileSync(
    mockBin,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "0.33.0"
  exit 0
fi
if [ "$1" = "doctor" ]; then
  echo "ℹ Running diagnostics..."
  echo '{"ok":true,"checks":[{"name":"Team config valid","ok":true}]}'
  exit 0
fi
if [ "$1" = "--dry-run" ] && [ "$2" = "pull" ]; then
  echo "DRY RUN: would sync rules/agenthub-protocol.md to https://x-access-token:gho_secret@github.com/example/team-repo.git"
  exit 0
fi
if [ "$1" = "pull" ]; then
  echo "Pulled rules/agenthub-protocol.md successfully"
  exit 0
fi
echo "unknown args: $@" >&2
exit 1
`,
    { mode: 0o755 },
  );

  return { home, teamRepo, configRepo, mockBin };
}

describe("TeamAI governance & distribution integration", () => {
  it("strips embedded credentials from Git remote URLs and normalizes AgentHub tool IDs", () => {
    expect(
      sanitizeGitRemoteUrl("https://x-access-token:gho_123456@github.com/org/repo.git"),
    ).toBe("https://github.com/org/repo.git");
    expect(sanitizeGitRemoteUrl("git@github.com:org/repo.git")).toBe("git@github.com:org/repo.git");
    expect(normalizeToTeamAiAgentId("antigravity-desktop")).toBe("agy");
    expect(normalizeToTeamAiAgentId("grok-build")).toBe("cursor");
    expect(normalizeToTeamAiAgentId("omp")).toBe("omp");
  });

  it("detects unhardened V1.5 §5.2 guardrails and hardens both local config and team repo safely", () => {
    const { home, teamRepo, configRepo, mockBin } = makeTempFixture();
    try {
      const cfg = loadCliConfig({ homeDir: home, configRepoDir: configRepo });

      const before = inspectTeamAi(cfg, { teamaiBin: mockBin });
      expect(before.installed).toBe(true);
      expect(before.version).toBe("0.33.0");
      expect(before.initialized).toBe(true);
      expect(before.repo.remote).toBe("https://github.com/example/team-repo.git");
      expect(before.repo.remote).not.toContain("gho_secret");
      expect(before.guardrails.compliant).toBe(false);
      expect(before.guardrails.passed_count).toBe(1); // Only ai_memory_boundary passes initially
      expect(before.protocol_in_repo.present).toBe(false);

      const hardened = hardenTeamAi(cfg, { applyRepo: true, teamaiBin: mockBin });
      expect(hardened.ok).toBe(true);
      expect(fs.existsSync(path.join(hardened.backup_dir, "config.yaml"))).toBe(true);
      expect(fs.existsSync(path.join(hardened.backup_dir, "teamai.yaml"))).toBe(true);
      expect(hardened.status.guardrails.compliant).toBe(true);
      expect(hardened.status.guardrails.passed_count).toBe(6);

      // Existing user config fields must remain intact
      expect(hardened.status.enabled_agents).toEqual(["codex", "cursor"]);
      expect(hardened.status.scope).toBe("user");
      expect(fs.readFileSync(path.join(teamRepo, "teamai.yaml"), "utf8")).toContain("team: demo-team");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("manages enabledAgents, syncs protocol, verifies ai-memory boundary, and integrates with doctor", async () => {
    const { home, teamRepo, configRepo, mockBin } = makeTempFixture();
    const prevEnvBin = process.env.AGENTHUB_TEAMAI_BIN;
    process.env.AGENTHUB_TEAMAI_BIN = mockBin;
    try {
      const cfg = loadCliConfig({ homeDir: home, configRepoDir: configRepo });

      // Put ai-memory wiring in Codex hooks so pull integrity check verifies it stays intact
      fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
      fs.writeFileSync(path.join(home, ".codex", "hooks.json"), '{"ai-memory":true}\n', "utf8");

      hardenTeamAi(cfg, { applyRepo: true, teamaiBin: mockBin });

      // Add OMP & Antigravity via AgentHub IDs
      const updated = updateTeamAiAgents(cfg, {
        add: ["omp", "antigravity-desktop"],
        teamaiBin: mockBin,
      });
      expect(updated.enabled_agents).toEqual(["codex", "cursor", "omp", "agy"]);

      // Sync global protocol + dry-run pull (and confirm embedded token in stdout gets redacted)
      const synced = syncProtocolToTeamAi(cfg, { dryRun: true, teamaiBin: mockBin });
      expect(synced.protocol_rev).toBe("2027.01-1");
      expect(synced.status.protocol_in_repo.matches_expected).toBe(true);
      expect(synced.pull_result?.ok).toBe(true);
      expect(synced.pull_result?.ai_memory_intact).toBe(true);
      expect(synced.pull_result?.stdout).not.toContain("gho_secret");

      // Direct pull & teamai doctor
      const pulled = runTeamAiPull(cfg, { force: true, teamaiBin: mockBin });
      expect(pulled.ok).toBe(true);
      expect(pulled.ai_memory_intact).toBe(true);

      const doc = runTeamAiDoctor(cfg, { teamaiBin: mockBin });
      expect(doc.ok).toBe(true);
      expect(doc.checks_total).toBe(1);
      expect(doc.checks_failed).toBe(0);

      // AgentHub doctor should now see teamai check as OK
      const ahDoctor = await runDoctor(cfg, { skipRemoteProbes: true });
      const teamaiCheck = ahDoctor.checks.find((c) => c.id === "teamai");
      expect(teamaiCheck?.status).toBe("ok");

      // Introducing an ai-memory overlap in TeamAI mcp/ must fail the guardrail
      fs.mkdirSync(path.join(teamRepo, "mcp"), { recursive: true });
      fs.writeFileSync(path.join(teamRepo, "mcp", "ai-memory.json"), '{"command":"ai-memory"}', "utf8");
      const overlap = inspectTeamAi(cfg, { teamaiBin: mockBin });
      expect(overlap.guardrails.compliant).toBe(false);
      const boundary = overlap.guardrails.checks.find((c) => c.id === "ai_memory_boundary");
      expect(boundary?.ok).toBe(false);
      expect(boundary?.severity).toBe("fail");
    } finally {
      if (prevEnvBin === undefined) delete process.env.AGENTHUB_TEAMAI_BIN;
      else process.env.AGENTHUB_TEAMAI_BIN = prevEnvBin;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
