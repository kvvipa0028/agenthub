import path from "node:path";
import { generateToken } from "./crypto.js";
import { AgentHubService, type Actor } from "./service.js";
import { restoreAndVerifyBackup } from "./storage.js";

const ROOT_ACTOR: Actor = {
  id: "root",
  label: "owner-cli",
  tool_name: "admin-cli",
  device_name: "server",
  role: "admin",
  is_root: true,
};

function parseFlags(args: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith("--")) {
      const key = token.slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

function openService(): AgentHubService {
  const dataDir = process.env.AGENTHUB_DATA_DIR || path.resolve("data");
  const adminToken = process.env.AGENTHUB_ADMIN_TOKEN || "";
  const tokenPepper = process.env.AGENTHUB_TOKEN_PEPPER || "";
  return new AgentHubService({ dataDir, adminToken, tokenPepper });
}

async function main(): Promise<void> {
  const { positional, flags } = parseFlags(process.argv.slice(2));
  const [group, sub] = positional;

  if (group === "generate-secret") {
    const prefix = flags.prefix === "ahadm" ? "ahadm" : "ahkey";
    console.log(generateToken(prefix));
    return;
  }

  if (group === "restore-verify") {
    const from = String(flags.from ?? "");
    const target = String(flags.target ?? "");
    if (!from || !target) {
      console.error("用法: admin-cli restore-verify --from <备份目录> --target <空目标目录>");
      process.exit(1);
    }
    const res = await restoreAndVerifyBackup(from, target);
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  const service = openService();
  try {
    if (group === "key" && sub === "add") {
      const label = String(flags.label ?? "");
      const tool = String(flags.tool ?? "");
      const device = String(flags.device ?? "");
      const role = flags.role === "admin" ? "admin" : "agent";
      if (!label || !tool || !device) {
        console.error("用法: admin-cli key add --label <名> --tool <工具> --device <设备> [--role agent|admin]");
        process.exit(1);
      }
      const created = service.createApiKey(ROOT_ACTOR, { label, tool_name: tool, device_name: device, role });
      console.log(JSON.stringify(created, null, 2));
      return;
    }

    if (group === "key" && sub === "list") {
      console.log(JSON.stringify(service.listApiKeys(ROOT_ACTOR), null, 2));
      return;
    }

    if (group === "key" && sub === "revoke") {
      const target = positional[2] ?? String(flags.id ?? flags.label ?? "");
      if (!target || flags.yes !== true) {
        console.error("用法: admin-cli key revoke <id-or-label> --yes");
        process.exit(1);
      }
      const revoked = service.revokeApiKey(ROOT_ACTOR, target);
      console.log(JSON.stringify(revoked, null, 2));
      return;
    }

    if (group === "project" && sub === "list") {
      console.log(JSON.stringify(service.listProjects(), null, 2));
      return;
    }

    if (group === "project" && sub === "exclude") {
      const slug = positional[2] ?? String(flags.slug ?? "");
      if (!slug) {
        console.error("用法: admin-cli project exclude <slug> [--undo]");
        process.exit(1);
      }
      const updated = service.upsertProjectAdmin(ROOT_ACTOR, { slug, excluded: flags.undo !== true });
      console.log(JSON.stringify(updated, null, 2));
      return;
    }

    if (group === "backup") {
      const outDir = typeof flags.out === "string" ? flags.out : undefined;
      const retain = typeof flags.retain === "string" ? Number(flags.retain) : 14;
      const res = await service.triggerBackup(ROOT_ACTOR, { outDir, retain });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (group === "audit") {
      const limit = typeof flags.limit === "string" ? Number(flags.limit) : 50;
      console.log(JSON.stringify(service.listAuditEvents(ROOT_ACTOR, limit), null, 2));
      return;
    }

    if (group === "status") {
      console.log(JSON.stringify(service.getStatus(), null, 2));
      return;
    }

    console.error(
      [
        "AgentHub S1b 服务端管理命令:",
        "  key add --label <name> --tool <tool> --device <device> [--role agent|admin]",
        "  key list",
        "  key revoke <id-or-label> --yes",
        "  project list",
        "  project exclude <slug> [--undo]",
        "  backup [--out <dir>] [--retain 14]",
        "  restore-verify --from <backup-dir> --target <empty-dir>",
        "  audit [--limit 50]",
        "  status",
        "  generate-secret [--prefix ahadm|ahkey]",
      ].join("\n"),
    );
    process.exit(1);
  } finally {
    service.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
