import type { Readable } from "node:stream";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { ZodError, z } from "zod";
import {
  AppError,
  Errors,
  adminCreateKeySchema,
  adminUpsertProjectSchema,
  artifactQuerySchema,
  codeStateRecordSchema,
  uploadCommitSchema,
  uploadInitSchema,
} from "@agenthub/contracts";
import { AgentHubService, type Actor } from "./service.js";

const uuidSchema = z.string().uuid("无效的 UUID");
const versionSchema = z.coerce.number().int().positive("无效的版本号");
const limitSchema = z.coerce.number().int().min(1).max(200).default(50);

declare module "fastify" {
  interface FastifyRequest {
    actor?: Actor;
  }
}

function parseOrThrow<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const msg = result.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
    throw Errors.badRequest(msg, result.error.issues);
  }
  return result.data;
}

export function buildServer(service: AgentHubService, options?: { logger?: boolean }): FastifyInstance {
  const app = Fastify({
    logger: options?.logger ?? false,
    bodyLimit: 2 * 1024 * 1024, // 2 MiB max for JSON metadata routes; binary uploads stream directly
    trustProxy: true,
  });

  // Stream binary upload bodies directly to staging without buffering whole file in RAM
  app.addContentTypeParser("application/octet-stream", (_req, payload, done) => {
    done(null, payload);
  });

  // Security headers on all responses (no browser admin UI, no wildcard CORS)
  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("x-content-type-options", "nosniff");
    reply.header("cache-control", "no-store");
    return payload;
  });

  app.setErrorHandler((err: unknown, _req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof AppError) {
      return reply.status(err.httpStatus).send({
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      });
    }
    if (err instanceof ZodError) {
      return reply.status(400).send({
        error: {
          code: "BAD_REQUEST",
          message: err.issues.map((i) => i.message).join("; "),
        },
      });
    }
    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr?.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({
        error: {
          code: fastifyErr.code ?? "BAD_REQUEST",
          message: fastifyErr.message ?? "请求无效",
        },
      });
    }
    app.log.error(err);
    return reply.status(500).send({
      error: {
        code: "INTERNAL_ERROR",
        message: "服务端内部错误",
      },
    });
  });

  // Explicitly disable browser UI root (V1.5 §1.1 & §10)
  app.get("/", async (_req, reply) => {
    return reply.status(404).send({
      error: {
        code: "NOT_FOUND",
        message: "无浏览器管理台，请使用 AgentHub CLI / MCP 或桌面端",
      },
    });
  });

  // Unauthenticated liveness probe
  app.get("/health", async () => {
    const sqliteOk = service.db.healthCheck();
    return {
      ok: sqliteOk,
      service: "agenthub-archive",
      version: "1.5.0",
      sqlite: sqliteOk ? "ok" : "error",
    };
  });

  // Authenticated API plugin
  app.register(async (api) => {
    api.addHook("preHandler", async (req) => {
      req.actor = service.authenticateBearer(req.headers.authorization);
    });

    api.get("/api/v1/whoami", async (req) => {
      const actor = req.actor!;
      return {
        id: actor.id,
        label: actor.label,
        tool_name: actor.tool_name,
        device_name: actor.device_name,
        role: actor.role,
      };
    });

    api.get("/api/v1/status", async () => {
      return service.getStatus();
    });

    api.get("/api/v1/projects", async () => {
      return { projects: service.listProjects() };
    });

    // Uploads (init -> PUT bytes -> commit)
    api.post("/api/v1/uploads/init", async (req) => {
      const body = parseOrThrow(uploadInitSchema, req.body);
      return service.initUpload(req.actor!, body);
    });

    api.put("/api/v1/uploads/:id", async (req) => {
      const { id } = parseOrThrow(z.object({ id: uuidSchema }), req.params);
      const stream = req.body as Readable | undefined;
      if (!stream || typeof (stream as Readable)[Symbol.asyncIterator] !== "function") {
        throw Errors.badRequest("上传内容必须使用 application/octet-stream");
      }
      return service.putUploadBytes(req.actor!, id, stream);
    });

    api.post("/api/v1/uploads/:id/commit", async (req) => {
      const { id } = parseOrThrow(z.object({ id: uuidSchema }), req.params);
      const body = parseOrThrow(uploadCommitSchema, req.body);
      return service.commitUpload(req.actor!, id, body);
    });

    // Artifacts query, metadata, download
    api.get("/api/v1/artifacts", async (req) => {
      const query = parseOrThrow(artifactQuerySchema, req.query);
      return service.searchArtifacts(req.actor!, query);
    });

    api.get("/api/v1/artifacts/:id", async (req) => {
      const { id } = parseOrThrow(z.object({ id: uuidSchema }), req.params);
      return service.getArtifactDetail(req.actor!, id);
    });

    api.get("/api/v1/artifacts/:id/versions/:version/download", async (req, reply) => {
      const params = parseOrThrow(
        z.object({ id: uuidSchema, version: versionSchema }),
        req.params,
      );
      const { artifact, version, stream } = service.openArtifactDownload(
        req.actor!,
        params.id,
        params.version,
      );
      const encodedName = encodeURIComponent(String(artifact.logical_name));
      reply.header("content-type", version.media_type || "application/octet-stream");
      reply.header("content-length", String(version.size_bytes));
      reply.header("content-disposition", `attachment; filename*=UTF-8''${encodedName}`);
      reply.header("x-agenthub-sha256", version.sha256);
      reply.header("x-agenthub-version", String(version.version));
      reply.header("x-agenthub-trust-level", "untrusted_data");
      return reply.send(stream);
    });

    // CodeState
    api.post("/api/v1/code-state", async (req) => {
      const body = parseOrThrow(codeStateRecordSchema, req.body);
      return { code_state: service.recordCodeState(req.actor!, body) };
    });

    api.get("/api/v1/code-state", async (req) => {
      const query = parseOrThrow(
        z.object({
          project: z.string().min(1).max(128).optional(),
          limit: limitSchema,
        }),
        req.query,
      );
      return { code_states: service.listCodeStates(query.project, query.limit) };
    });

    // Admin routes (strictly role === 'admin' or root token; agent keys get 403)
    api.get("/api/v1/admin/keys", async (req) => {
      return { keys: service.listApiKeys(req.actor!) };
    });

    api.post("/api/v1/admin/keys", async (req) => {
      const body = parseOrThrow(adminCreateKeySchema, req.body);
      return service.createApiKey(req.actor!, body);
    });

    api.post("/api/v1/admin/keys/:id/revoke", async (req) => {
      const { id } = parseOrThrow(z.object({ id: z.string().min(1).max(120) }), req.params);
      return { key: service.revokeApiKey(req.actor!, id) };
    });

    api.put("/api/v1/admin/projects", async (req) => {
      const body = parseOrThrow(adminUpsertProjectSchema, req.body);
      return { project: service.upsertProjectAdmin(req.actor!, body) };
    });

    api.get("/api/v1/admin/audit", async (req) => {
      const query = parseOrThrow(z.object({ limit: limitSchema }), req.query);
      return { events: service.listAuditEvents(req.actor!, query.limit) };
    });

    api.post("/api/v1/admin/backup", async (req) => {
      const body = parseOrThrow(
        z
          .object({
            retain: z.number().int().min(1).max(90).optional(),
          })
          .strict()
          .optional(),
        req.body ?? {},
      );
      return service.triggerBackup(req.actor!, { retain: body?.retain ?? 14 });
    });
  });

  return app;
}
