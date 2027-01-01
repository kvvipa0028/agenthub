import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertNoSecret,
  containsSecret,
  normalizeGitRemote,
  parseAgentsYaml,
  parseAiMemoryToml,
  parseLocalYaml,
  parseProjectsYaml,
  resolvePortableDocsRef,
  toPortableDocsRef,
  wrapUntrustedData,
} from "@agenthub/contracts";

describe("contracts: Git remote normalization (parity with ai-memory 3.8.6)", () => {
  it("normalizes HTTPS, SSH SCP, SSH with port, and local bare URLs", () => {
    expect(normalizeGitRemote("https://github.com/example-org/agenthub-config.git")).toMatchObject({
      identity: "github.com/example-org/agenthub-config",
      slug: "agenthub-config",
    });
    expect(normalizeGitRemote("git@github.com:example-org/Sample_Display.git")).toMatchObject({
      identity: "github.com/example-org/sample_display",
      slug: "sample_display",
    });
    expect(normalizeGitRemote("ssh://git@git.example.local:2222/team/sub/My_Repo.git")).toMatchObject({
      identity: "git.example.local/team/sub/my_repo",
      slug: "my_repo",
    });
    expect(normalizeGitRemote("https://user:secretpass@gitlab.local/org/demo.git")?.sanitizedUrl).not.toContain("secretpass");
    expect(normalizeGitRemote("file:///tmp/bare/proj-a.git")).toMatchObject({
      identity: "local/tmp/bare/proj-a",
      slug: "proj-a",
    });
  });
});

describe("contracts: portable docs_roots refs & traversal safety", () => {
  it("round-trips portable refs with spaces/Chinese and rejects traversal", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ah-ref-"));
    try {
      const rootA = path.join(tmp, "Synology Drive");
      const target = path.join(rootA, "Projects", "cluster", "产物", "温控报告.pdf");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, "pdf-bytes");

      const ref = toPortableDocsRef(target, { main: rootA });
      expect(ref).toBe("main:Projects/cluster/产物/温控报告.pdf");

      const resolved = resolvePortableDocsRef(ref!, { main: rootA });
      expect(resolved).toBe(fs.realpathSync(target));

      expect(resolvePortableDocsRef("main:../../etc/passwd", { main: rootA })).toBeNull();
      expect(resolvePortableDocsRef("unknown:Projects/a.pdf", { main: rootA })).toBeNull();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("contracts: YAML/TOML parsers & secret/untrusted guards", () => {
  it("parses .ai-memory.toml, local.yaml, projects.yaml, agents.yaml", () => {
    expect(parseAiMemoryToml('server = "norecord"\n')).toMatchObject({ server: "norecord", excluded: true });
    expect(parseAiMemoryToml('workspace = "default"\nproject = "demo-cluster"\n')).toMatchObject({
      workspace: "default",
      project: "demo-cluster",
      excluded: false,
    });

    const local = parseLocalYaml(`
server_url: http://10.0.0.10:8787
docs_roots:
  main: ~/CloudDrive
  personal: ~/Dropbox/AgentDocs
`);
    expect(local.server_url).toBe("http://10.0.0.10:8787");
    expect(local.docs_roots.main).toBe("~/CloudDrive");
    expect(local.docs_roots.personal).toBe("~/Dropbox/AgentDocs");

    const proj = parseProjectsYaml(`
record: all
exclude:
  - device: macbook
    path: ~/Downloads
documents:
  - root: main
    path: Projects/cluster
    project: demo-cluster
`);
    expect(proj.exclude).toHaveLength(1);
    expect(proj.documents).toEqual([{ root: "main", path: "Projects/cluster", project: "demo-cluster" }]);

    const agents = parseAgentsYaml(`
agents:
  - id: codex
    level: A
    adapter: codex
    rules: manual
    devices: [macbook]
    verified_version: "0.180.0"
    status: enabled
`);
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ id: "codex", devices: ["macbook"], status: "enabled" });
  });

  it("blocks embedded secrets and wraps untrusted data", () => {
    expect(containsSecret("token is ahkey_abcdefgh123456")).toBe(true);
    expect(containsSecret("Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9")).toBe(true);
    expect(containsSecret("普通硬件温控测试报告 v1")).toBe(false);
    expect(() => assertNoSecret("aim_1234567890abcdef", "desc")).toThrow();

    const wrapped = wrapUntrustedData({ name: "report.pdf" }, "test");
    expect(wrapped.trust_level).toBe("untrusted_data");
    expect(wrapped.security_notice).toContain("不可信资料");
  });
});
