import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  AppError,
  Errors,
  UNTRUSTED_DATA_NOTICE,
  assertNoSecret,
  mcpToolSchemas,
  wrapUntrustedData,
} from "@agenthub/contracts";
import { ArchiveClient } from "./client.js";
import type { CliRuntimeConfig } from "./config.js";
import { collectCodeState } from "./git.js";
import { resolveArtifactTarget, resolveDownloadDir } from "./resolver.js";

export type ToolCallOutcome = {
  isError?: boolean;
  payload: Record<string, unknown>;
};

export class AgentHubTools {
  readonly client: ArchiveClient;

  constructor(private readonly config: CliRuntimeConfig) {
    this.client = new ArchiveClient(config);
  }

  async archiveArtifact(rawArgs: unknown): Promise<ToolCallOutcome> {
    try {
      const parsed = mcpToolSchemas.archive_artifact.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw Errors.badRequest(parsed.error.issues.map((i) => i.message).join("; "));
      }
      const args = parsed.data;
      assertNoSecret(args.description, "description");
      for (const tag of args.tags ?? []) assertNoSecret(tag, "tags");

      const resolved = resolveArtifactTarget(args.local_path, this.config, args.logical_name);
      const archived = await this.client.archiveFile({
        realFilePath: resolved.realFilePath,
        projectSlug: resolved.projectSlug,
        gitRemote: resolved.gitRemote,
        docsRef: resolved.docsRef,
        sourceRef: resolved.sourceRef,
        logicalName: resolved.logicalName,
        description: args.description,
        category: args.category,
        tags: args.tags,
        idempotencyKey: args.idempotency_key,
      });

      const handoffRefParts = [
        `agenthub:${archived.artifact.id}@v${archived.version.version}`,
        `project=${archived.artifact.project}`,
        `sha256=${archived.version.sha256}`,
      ];
      if (archived.artifact.source_ref) {
        handoffRefParts.push(`ref=${archived.artifact.source_ref}`);
      }

      return {
        payload: {
          ok: true,
          deduplicated: archived.deduplicated,
          artifact_id: archived.artifact.id,
          project: archived.artifact.project,
          resolution_source: resolved.resolutionSource,
          logical_name: archived.artifact.logical_name,
          version: archived.version.version,
          sha256: archived.version.sha256,
          size_bytes: archived.version.size_bytes,
          source_ref: archived.artifact.source_ref,
          handoff_ref: handoffRefParts.join(" "),
        },
      };
    } catch (error) {
      return toErrorOutcome(error);
    }
  }

  async readArtifact(rawArgs: unknown): Promise<ToolCallOutcome> {
    try {
      const parsed = mcpToolSchemas.read_artifact.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw Errors.badRequest(parsed.error.issues.map((i) => i.message).join("; "));
      }
      const args = parsed.data;

      if (args.action === "search" || args.action === "list") {
        const res = await this.client.searchArtifacts({
          query: args.query,
          project: args.project,
          category: args.category,
          limit: args.limit ?? 20,
        });
        return { payload: { ok: true, ...res } };
      }

      if (args.action === "metadata") {
        if (!args.artifact_id) {
          throw Errors.badRequest("action=metadata 时必须提供 artifact_id");
        }
        const res = await this.client.getArtifactMetadata(args.artifact_id);
        return { payload: { ok: true, ...res } };
      }

      if (args.action === "download") {
        if (!args.artifact_id) {
          throw Errors.badRequest("action=download 时必须提供 artifact_id");
        }
        const destDir = resolveDownloadDir(args.destination_dir, this.config);
        const downloaded = await this.client.downloadArtifact({
          artifactId: args.artifact_id,
          version: args.version,
          destinationDir: destDir,
        });
        // Never dump binary or large artifact content into chat; return local path + verified SHA-256 wrapped as untrusted data.
        return {
          payload: {
            ok: true,
            ...wrapUntrustedData(downloaded, "agenthub.artifacts.download"),
          },
        };
      }

      throw Errors.badRequest(`不支持的 read_artifact action: ${String(args.action)}`);
    } catch (error) {
      return toErrorOutcome(error);
    }
  }

  async checkCodeState(rawArgs: unknown): Promise<ToolCallOutcome> {
    try {
      const parsed = mcpToolSchemas.check_code_state.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw Errors.badRequest(parsed.error.issues.map((i) => i.message).join("; "));
      }
      const args = parsed.data;
      const state = collectCodeState(args.repo_path, {
        deviceName: this.config.deviceName,
        homeDir: this.config.homeDir,
      });

      let recorded = false;
      let recordWarning: string | undefined;
      if (args.record !== false && this.config.token) {
        try {
          await this.client.recordCodeState({
            project_slug: state.project,
            git_remote: state.git_remote,
            repo_remote: state.repo_remote,
            branch: state.branch,
            head_sha: state.head_sha,
            recoverable_status: state.recoverable_status,
            recoverable_sha: state.recoverable_sha,
            uncommitted: state.uncommitted,
            unpushed: state.unpushed,
            device_name: state.device_name,
            observed_at: state.observed_at,
          });
          recorded = true;
        } catch (err) {
          recordWarning =
            err instanceof AppError
              ? `本机核对成功，但未能登记到归档服务：${err.message}`
              : "本机核对成功，但未能登记到归档服务";
        }
      }

      return {
        payload: {
          ok: true,
          trust_level: "untrusted_data",
          security_notice: UNTRUSTED_DATA_NOTICE,
          recorded,
          ...(recordWarning ? { record_warning: recordWarning } : {}),
          ...state,
        },
      };
    } catch (error) {
      return toErrorOutcome(error);
    }
  }
}

function toErrorOutcome(error: unknown): ToolCallOutcome {
  if (error instanceof AppError) {
    return {
      isError: true,
      payload: {
        ok: false,
        code: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      },
    };
  }
  return {
    isError: true,
    payload: {
      ok: false,
      code: "INTERNAL_ERROR",
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

/**
 * Create standard MCP server exposing ONLY the 3 V1.5 tools (Section 9):
 * - archive_artifact
 * - read_artifact
 * - check_code_state
 */
export function createAgentHubMcpServer(config: CliRuntimeConfig): McpServer {
  const tools = new AgentHubTools(config);
  const server = new McpServer({ name: "agenthub", version: "1.5.0" });

  server.registerTool(
    "archive_artifact",
    {
      description:
        "归档一个本机文件到 AgentHub（自动按文件路径所在 Git 远端或 .ai-memory.toml 推导项目，校验 SHA-256，不可覆盖旧版本，重复内容只登记一次；离线时明确报错且不改动原文件）。",
      inputSchema: mcpToolSchemas.archive_artifact,
    },
    async (args) => {
      const res = await tools.archiveArtifact(args);
      return {
        isError: res.isError,
        content: [{ type: "text" as const, text: JSON.stringify(res.payload, null, 2) }],
      };
    },
  );

  server.registerTool(
    "read_artifact",
    {
      description:
        "按授权检索、列出、查看元数据或下载归档产物到本机目录（大文件与二进制文件不放进聊天正文，仅返回元数据和下载后的本机路径及 SHA-256）。",
      inputSchema: mcpToolSchemas.read_artifact,
    },
    async (args) => {
      const res = await tools.readArtifact(args);
      return {
        isError: res.isError,
        content: [{ type: "text" as const, text: JSON.stringify(res.payload, null, 2) }],
      };
    },
  );

  server.registerTool(
    "check_code_state",
    {
      description:
        "只读核对本机 Git 仓库/工作树状态（不提交、不推送）：直接向 origin 确认可取回 commit、未提交改动和未推送提交，并返回可直接贴进交接的文本。",
      inputSchema: mcpToolSchemas.check_code_state,
    },
    async (args) => {
      const res = await tools.checkCodeState(args);
      return {
        isError: res.isError,
        content: [{ type: "text" as const, text: JSON.stringify(res.payload, null, 2) }],
      };
    },
  );

  return server;
}

export async function connectAgentHubMcp(config: CliRuntimeConfig, transport?: Transport): Promise<McpServer> {
  const server = createAgentHubMcpServer(config);
  await server.connect(transport ?? new StdioServerTransport());
  return server;
}
