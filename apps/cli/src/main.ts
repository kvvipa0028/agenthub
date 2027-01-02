import { expandHomePath, type ArtifactCategory } from "@agenthub/contracts";
import { ArchiveClient } from "./client.js";
import { loadCliConfig, writeSecretTokenFile } from "./config.js";
import { formatDoctorReport, runDoctor } from "./doctor.js";
import { AgentHubTools, connectAgentHubMcp } from "./mcp.js";
import {
  archiveFromInbox,
  exportWebBrief,
  listInboxFiles,
  normalizeWebTarget,
} from "./s2-web.js";
import {
  disableTool,
  onboardTool,
  previewToolOnboard,
  scanLocalAgents,
} from "./tools-manager.js";
import {
  hardenTeamAi,
  inspectTeamAi,
  runTeamAiDoctor,
  runTeamAiPull,
  syncProtocolToTeamAi,
  updateTeamAiAgents,
} from "./teamai.js";

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

async function main(): Promise<void> {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const [cmd, sub] = positional;

  const config = loadCliConfig({
    serverUrl: typeof flags["server-url"] === "string" ? flags["server-url"] : undefined,
    tokenFilePath: typeof flags["token-file"] === "string" ? flags["token-file"] : undefined,
    configRepoDir: typeof flags["config-repo"] === "string" ? flags["config-repo"] : undefined,
  });

  if (cmd === "mcp") {
    await connectAgentHubMcp(config);
    return;
  }

  const tools = new AgentHubTools(config);

  if (cmd === "archive") {
    const localPath = positional[1] ?? String(flags.path ?? "");
    const description = String(flags.desc ?? flags.description ?? "");
    if (!localPath || !description) {
      console.error("用法: agenthub archive <文件路径|main:...> --desc <说明> [--name <名>] [--category <分类>] [--tags a,b]");
      process.exit(1);
    }
    const tags = typeof flags.tags === "string" ? flags.tags.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
    const outcome = await tools.archiveArtifact({
      local_path: localPath,
      description,
      logical_name: typeof flags.name === "string" ? flags.name : undefined,
      category: typeof flags.category === "string" ? flags.category : undefined,
      tags,
      idempotency_key: typeof flags["idempotency-key"] === "string" ? flags["idempotency-key"] : undefined,
    });
    console.log(JSON.stringify(outcome.payload, null, 2));
    if (outcome.isError) process.exit(1);
    return;
  }

  if (cmd === "read") {
    const action = (sub ?? String(flags.action ?? "search")) as "search" | "list" | "metadata" | "download";
    const outcome = await tools.readArtifact({
      action,
      query: typeof flags.query === "string" ? flags.query : undefined,
      project: typeof flags.project === "string" ? flags.project : undefined,
      category: typeof flags.category === "string" ? flags.category : undefined,
      artifact_id: typeof flags.id === "string" ? flags.id : positional[2],
      version: typeof flags.version === "string" ? Number(flags.version) : undefined,
      destination_dir: typeof flags.dest === "string" ? flags.dest : undefined,
      limit: typeof flags.limit === "string" ? Number(flags.limit) : undefined,
    });
    console.log(JSON.stringify(outcome.payload, null, 2));
    if (outcome.isError) process.exit(1);
    return;
  }

  if (cmd === "code-state") {
    const repoPath = positional[1] ?? process.cwd();
    const outcome = await tools.checkCodeState({
      repo_path: repoPath,
      record: flags["no-record"] !== true,
    });
    if (flags.markdown === true && typeof outcome.payload.handoff_markdown === "string") {
      console.log(outcome.payload.handoff_markdown);
    } else {
      console.log(JSON.stringify(outcome.payload, null, 2));
    }
    if (outcome.isError) process.exit(1);
    return;
  }

  if (cmd === "doctor") {
    const report = await runDoctor(config, { skipRemoteProbes: flags.offline === true });
    if (flags.json === true) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatDoctorReport(report));
    }
    if (report.overall === "fail") process.exit(1);
    return;
  }

  if (cmd === "status") {
    const client = new ArchiveClient(config);
    const health = await client.health();
    const status = health.ok && config.token ? await client.status() : null;
    console.log(JSON.stringify({ server_url: config.serverUrl, health, status }, null, 2));
    if (!health.ok) process.exit(1);
    return;
  }

  if (cmd === "save-token") {
    const token = positional[1] ?? String(flags.token ?? "");
    const outPath = typeof flags.out === "string" ? expandHomePath(flags.out, config.homeDir) : config.tokenFilePath;
    if (!token) {
      console.error("用法: agenthub save-token <token> [--out <路径>]");
      process.exit(1);
    }
    writeSecretTokenFile(outPath, token);
    console.log(`已以 0600 权限写入令牌文件: ${outPath}`);
    return;
  }

  if (cmd === "key") {
    const client = new ArchiveClient(config);
    if (sub === "list") {
      console.log(JSON.stringify(await client.adminListKeys(), null, 2));
      return;
    }
    if (sub === "add") {
      const label = String(flags.label ?? "");
      const tool = String(flags.tool ?? "");
      const device = String(flags.device ?? config.deviceName);
      const role = flags.role === "admin" ? "admin" : "agent";
      if (!label || !tool) {
        console.error("用法: agenthub key add --label <名> --tool <工具> [--device <设备>] [--role agent|admin]");
        process.exit(1);
      }
      console.log(JSON.stringify(await client.adminCreateKey({ label, tool_name: tool, device_name: device, role }), null, 2));
      return;
    }
    if (sub === "revoke") {
      const target = positional[2] ?? String(flags.id ?? "");
      if (!target || flags.yes !== true) {
        console.error("用法: agenthub key revoke <id-or-label> --yes");
        process.exit(1);
      }
      console.log(JSON.stringify(await client.adminRevokeKey(target), null, 2));
      return;
    }
  }

  if (cmd === "backup") {
    const client = new ArchiveClient(config);
    const retain = typeof flags.retain === "string" ? Number(flags.retain) : 14;
    console.log(JSON.stringify(await client.adminTriggerBackup(retain), null, 2));
    return;
  }

  if (cmd === "export-brief") {
    const project = String(flags.project ?? positional[1] ?? "");
    const rawTarget = String(flags.target ?? "chatgpt-web");
    const scope = flags.scope === "company" ? "company" : "personal";
    if (!project) {
      console.error(
        "用法: agenthub export-brief --project <项目名> --target chatgpt-web|gemini-web|grok-web [--scope personal|company] [--out <路径>]",
      );
      process.exit(1);
    }
    const res = await exportWebBrief(config, {
      project,
      target: normalizeWebTarget(rawTarget),
      scope,
      outPath: typeof flags.out === "string" ? flags.out : undefined,
      extraNotes: typeof flags.notes === "string" ? flags.notes : undefined,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "inbox") {
    if (!sub || sub === "list") {
      console.log(JSON.stringify({ inbox: listInboxFiles(config) }, null, 2));
      return;
    }
    if (sub === "archive") {
      const filePath = positional[2] ?? String(flags.file ?? "");
      const project = String(flags.project ?? "");
      const source = normalizeWebTarget(String(flags.source ?? "chatgpt-web"));
      const description = String(flags.desc ?? flags.description ?? "");
      if (!filePath || !project || !description) {
        console.error(
          "用法: agenthub inbox archive <文件路径> --project <项目名> --source chatgpt-web|gemini-web|grok-web --desc <说明> [--category report] [--move]",
        );
        process.exit(1);
      }
      const res = await archiveFromInbox(config, {
        filePath,
        project,
        source,
        description,
        category: (typeof flags.category === "string" ? flags.category : "report") as ArtifactCategory,
        logicalName: typeof flags.name === "string" ? flags.name : undefined,
        moveToProcessed: flags.move === true,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
  }

  if (cmd === "tools") {
    if (!sub || sub === "scan") {
      const result = scanLocalAgents(config, { includeUninstalled: flags.all === true });
      if (flags.json === true) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `本机检测到 ${result.summary.installed_count} 个 AI 工具（已接入 ${result.summary.enabled_count}，可选接入 ${result.summary.available_count}，手动/受限 ${result.summary.manual_or_restricted_count}）：`,
        );
        for (const a of result.agents) {
          console.log(
            `  [${a.status}] ${a.id} (${a.display_name}, ${a.level}级, v=${a.version ?? "unknown"})`,
          );
        }
      }
      return;
    }
    if (sub === "preview") {
      const id = positional[2] ?? String(flags.id ?? "");
      if (!id) {
        console.error("用法: agenthub tools preview <tool-id>");
        process.exit(1);
      }
      console.log(JSON.stringify(previewToolOnboard(config, id), null, 2));
      return;
    }
    if (sub === "onboard") {
      const id = positional[2] ?? String(flags.id ?? "");
      if (!id) {
        console.error(
          "用法: agenthub tools onboard <tool-id> --confirm [--agenthub-token <tok>] [--ai-memory-token <tok>] [--auto-ssh-ai-memory]",
        );
        process.exit(1);
      }
      const res = onboardTool(config, {
        id,
        confirm: flags.confirm === true,
        agenthubToken:
          typeof flags["agenthub-token"] === "string"
            ? flags["agenthub-token"]
            : process.env.AGENTHUB_ONBOARD_AGENTHUB_TOKEN,
        aiMemoryToken:
          typeof flags["ai-memory-token"] === "string"
            ? flags["ai-memory-token"]
            : process.env.AGENTHUB_ONBOARD_AIMEMORY_TOKEN,
        autoSshAiMemory: flags["auto-ssh-ai-memory"] === true,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "disable") {
      const id = positional[2] ?? String(flags.id ?? "");
      if (!id) {
        console.error("用法: agenthub tools disable <tool-id> --confirm");
        process.exit(1);
      }
      const res = disableTool(config, { id, confirm: flags.confirm === true });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
  }

  if (cmd === "teamai") {
    if (!sub || sub === "status") {
      const report = inspectTeamAi(config);
      if (flags.json === true) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(
          [
            `TeamAI 状态: installed=${report.installed} (v${report.version ?? "none"}), initialized=${report.initialized}, scope=${report.scope ?? "-"}`,
            `团队仓库: ${report.repo.remote ?? report.repo.local_path ?? "未配置"} (branch=${report.repo.branch ?? "-"}, head=${report.repo.head_sha ?? "-"})`,
            `安全基线 (V1.5 §5.2): ${report.guardrails.passed_count}/${report.guardrails.total_count} (${report.guardrails.compliant ? "合规" : "待加固"})`,
            ...report.guardrails.checks.map(
              (c) => `  [${c.ok ? "OK" : c.severity.toUpperCase()}] ${c.title}: 期望=${c.expected}，当前=${c.actual}`,
            ),
            `全局协议入库: ${report.protocol_in_repo.present ? `${report.protocol_in_repo.rev} (${report.protocol_in_repo.matches_expected ? "最新" : "需更新"})` : "尚未同步"}`,
            `已启用分发工具 (${report.enabled_agents.length}): ${report.enabled_agents.join(", ") || "(无)"}`,
          ].join("\n"),
        );
      }
      return;
    }
    if (sub === "harden") {
      const res = hardenTeamAi(config, { applyRepo: flags["no-repo"] !== true });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "sync-protocol") {
      const res = syncProtocolToTeamAi(config, {
        runPull: flags.pull === true,
        dryRun: flags["dry-run"] === true,
      });
      console.log(JSON.stringify(res, null, 2));
      if (res.pull_result && !res.pull_result.ok) process.exit(1);
      return;
    }
    if (sub === "pull") {
      const res = runTeamAiPull(config, {
        dryRun: flags["dry-run"] === true,
        force: flags.force === true,
        teamRef: typeof flags["team-ref"] === "string" ? flags["team-ref"] : undefined,
      });
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
    if (sub === "agents") {
      const splitCsv = (v: string | boolean | undefined): string[] | undefined =>
        typeof v === "string"
          ? v
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;
      const add = splitCsv(flags.add);
      const remove = splitCsv(flags.remove);
      const set = splitCsv(flags.set);
      if (!add && !remove && !set) {
        console.error("用法: agenthub teamai agents --add a,b | --remove c | --set a,b,c");
        process.exit(1);
      }
      const res = updateTeamAiAgents(config, { add, remove, set });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (sub === "doctor") {
      const res = runTeamAiDoctor(config);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
      return;
    }
  }

  console.error(
    [
      "AgentHub V1.5 本机程序（S1b + S2）:",
      "  agenthub mcp                                                  启动 3 工具 stdio MCP 服务",
      "  agenthub tools [scan|preview|onboard|disable]                 自动扫描本机 Agent 并按需接入/停用",
      "  agenthub teamai [status|harden|sync-protocol|pull|agents|doctor] 纳管 TeamAI 规则/Skills 分发与安全基线",
      "  agenthub archive <文件|main:...> --desc <说明> [--category c] 归档本机产物",
      "  agenthub read [search|list|metadata|download] [选项]          检索/查看/下载归档产物",
      "  agenthub code-state [仓库路径] [--markdown] [--no-record]     只读核对 Git 代码状态",
      "  agenthub export-brief --project <p> --target <web>            导出网页版脱敏 Markdown 简报（S2）",
      "  agenthub inbox [list|archive] [选项]                          列出或归档网页版回流产物（S2）",
      "  agenthub doctor [--json] [--offline]                          诊断规则、Hook、网盘、工具与服务状态",
      "  agenthub status                                               查询归档服务运行状态",
      "  agenthub save-token <token> [--out <路径>]                    以 0600 权限写入本机令牌",
      "  agenthub key [list|add|revoke]                                管理密钥（需管理员令牌）",
      "  agenthub backup [--retain 14]                                 触发服务端在线热备（需管理员令牌）",
    ].join("\n"),
  );
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
