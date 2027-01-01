import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadCliConfig } from "../../apps/cli/src/config.js";
import {
  disableTool,
  onboardTool,
  previewToolOnboard,
  scanLocalAgents,
} from "../../apps/cli/src/tools-manager.js";

const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Local Agent Discovery, Opt-in Onboarding & Safe Disable (V1.5 §6.5)", () => {
  it("scans installed tools, requires explicit confirm, preserves user MCP/rules, and disables cleanly", () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "ah-tools-home-"));
    const configRepo = path.join(fakeHome, "config-repo");
    cleanupDirs.push(fakeHome);

    // Simulate a locally installed Devin CLI (Level B) with existing user MCP & user rules
    fs.mkdirSync(path.join(fakeHome, ".config", "devin"), { recursive: true });
    fs.mkdirSync(path.join(configRepo, "rules"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".config", "devin", "mcp_config.json"),
      JSON.stringify({ mcpServers: { "user-custom": { command: "echo", args: ["hi"] } } }, null, 2),
    );
    fs.writeFileSync(
      path.join(fakeHome, ".config", "devin", "AGENTS.md"),
      "# My Personal Devin Rules\nAlways write tests.\n",
    );
    fs.writeFileSync(
      path.join(configRepo, "rules", "agenthub-protocol.md"),
      "agenthub-protocol-rev: 2027.01-1\n\n## Protocol\nRule body.\n",
    );

    const cfg = loadCliConfig({
      homeDir: fakeHome,
      configRepoDir: configRepo,
      deviceName: "macbook",
    });

    // 1. Scan detects devin as installed & not_joined
    const scan1 = scanLocalAgents(cfg);
    const devin1 = scan1.agents.find((a) => a.id === "devin");
    expect(devin1).toBeDefined();
    expect(devin1?.status).toBe("not_joined");
    expect(devin1?.can_auto_onboard).toBe(true);

    // 2. Preview lists planned changes without mutating files
    const preview = previewToolOnboard(cfg, "devin");
    expect(preview.planned_actions.length).toBeGreaterThan(0);

    // 3. Refuses onboarding without explicit confirm
    expect(() =>
      onboardTool(cfg, { id: "devin", confirm: false, agenthubToken: "ahkey_test_1234567890abcdef" }),
    ).toThrow(/确认/);

    // 4. Refuses auto-onboarding restricted tools like grok-bot
    expect(() => previewToolOnboard(cfg, "grok-bot")).toThrow(/安全受限/);

    // 5. Onboard devin with confirm -> preserves user-custom MCP & personal rules, writes 0600 token & agents.yaml
    const joined = onboardTool(cfg, {
      id: "devin",
      confirm: true,
      agenthubToken: "ahkey_devin_1234567890abcdef",
    });
    expect(joined.ok).toBe(true);
    expect(fs.existsSync(joined.backup_dir)).toBe(true);

    const mcpAfter = JSON.parse(
      fs.readFileSync(path.join(fakeHome, ".config", "devin", "mcp_config.json"), "utf8"),
    );
    expect(mcpAfter.mcpServers["user-custom"]).toBeDefined();
    expect(mcpAfter.mcpServers.agenthub).toBeDefined();
    // Zero plaintext token in mcp_config.json
    expect(JSON.stringify(mcpAfter)).not.toContain("ahkey_devin_1234567890abcdef");

    const rulesAfter = fs.readFileSync(path.join(fakeHome, ".config", "devin", "AGENTS.md"), "utf8");
    expect(rulesAfter).toContain("My Personal Devin Rules");
    expect(rulesAfter).toContain("agenthub-protocol-rev: 2027.01-1");

    const agentsYaml = fs.readFileSync(path.join(configRepo, "agents.yaml"), "utf8");
    expect(agentsYaml).toContain("id: devin");
    expect(agentsYaml).toContain("status: enabled");

    // 6. Disable devin -> strips ONLY agenthub/ai-memory entries & managed block, preserves user-custom MCP & personal rules!
    const disabled = disableTool(cfg, { id: "devin", confirm: true });
    expect(disabled.ok).toBe(true);
    const mcpFinal = JSON.parse(
      fs.readFileSync(path.join(fakeHome, ".config", "devin", "mcp_config.json"), "utf8"),
    );
    expect(mcpFinal.mcpServers["user-custom"]).toBeDefined();
    expect(mcpFinal.mcpServers.agenthub).toBeUndefined();

    const rulesFinal = fs.readFileSync(path.join(fakeHome, ".config", "devin", "AGENTS.md"), "utf8");
    expect(rulesFinal).toContain("My Personal Devin Rules");
    expect(rulesFinal).not.toContain("agenthub-protocol-rev:");

    const agentsYamlFinal = fs.readFileSync(path.join(configRepo, "agents.yaml"), "utf8");
    expect(agentsYamlFinal).toContain("status: disabled");
  });
});
