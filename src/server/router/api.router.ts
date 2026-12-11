import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { handleHistoryGet, handleStreamPost } from "../controllers/v1/agent.js";
import { getSettings } from "../utils/settings.js";
import authCheckPlugin from "../plugins/auth-check.plugin.js";
import { toClientUserData } from "../utils/session-identity.js";
import { serviceAccountRoutes } from "./service-accounts.router.js";

interface StreamRequest {
  message: string;
  thread_id: string;
  session_id: string;
  user_id: string;
}

async function apiRoutes(fastify: FastifyInstance) {
  // Public routes — no auth required
  fastify.get("/health", async () => {
    return { status: "ok", timestamp: new Date().toISOString() };
  });

  fastify.get("/version", async () => {
    return {
      version: process.env.APP_VERSION || "0.0.0",
      buildHash: process.env.BUILD_HASH || "dev",
      buildTime: process.env.BUILD_TIME || new Date().toISOString(),
      environment: process.env.ENVIRONMENT || "production",
    };
  });

  fastify.get("/announcement", {
    config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
  }, async () => {
    const cfg = getSettings();
    const envMessage = process.env.ANNOUNCEMENT_MESSAGE;
    const message = envMessage || cfg.announcement.message;
    const enabled = envMessage ? true : cfg.announcement.enabled;
    if (!enabled || !message) return { enabled: false };
    return {
      enabled: true,
      message,
      type: process.env.ANNOUNCEMENT_TYPE || cfg.announcement.type,
    };
  });

  fastify.get("/config/branding", async (_request, reply) => {
    const cfg = getSettings();
    reply.header("Cache-Control", "no-store");
    return cfg.branding;
  });

  fastify.get("/config/features", async (_request, reply) => {
    const cfg = getSettings();
    reply.header("Cache-Control", "no-store");
    return cfg.features;
  });

  fastify.get("/config/compliance", async (_request, reply) => {
    if (!fastify.hasDecorator("opa")) {
      return { enabled: false, violations: [] };
    }
    const violations = fastify.opa.evaluate();
    reply.header("Cache-Control", "no-store");
    return {
      enabled: true,
      loaded: fastify.opa.engine.isLoaded(),
      violations,
      compliant: violations.length === 0,
    };
  });

  fastify.get("/config/agent-structure", async (_request, reply) => {
    const cfg = getSettings();
    const agentHost = cfg.agent.endpoint || process.env.AGENT_HOST || "http://localhost:5002";

    try {
      const response = await fetch(`${agentHost}/config/agent-structure`, {
        signal: AbortSignal.timeout(5_000),
      });

      if (!response.ok) {
        return reply.code(response.status).send({
          error: "Unable to load agent structure",
        });
      }

      reply.header("Cache-Control", "no-store");
      return response.json();
    } catch {
      return reply.code(502).send({ error: "Unable to reach agent" });
    }
  });

  // Vite local serves HTML without session injection. Keep this off auth-check
  // so a missing cookie returns 401 JSON instead of a /login redirect (429s SSO).
  fastify.get("/me", async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Cache-Control", "no-store");
    if (request.session?.user) {
      return {
        ...toClientUserData(request.session),
        userRole: request.session.role ?? null,
      };
    }
    if (process.env.AUTH_ENABLED === "false") {
      return {
        ...toClientUserData({
          user: {
            preferred_username: "johnwick",
            name: "John Wick",
            displayName: "John",
            email: "johnwick@redhat.com",
          },
        }),
        userRole: null,
      };
    }
    return reply.code(401).send({ error: "unauthenticated" });
  });

  // Protected routes — auth required
  await fastify.register(async (protectedRoutes) => {
    await protectedRoutes.register(authCheckPlugin);
    await protectedRoutes.register(serviceAccountRoutes);

    protectedRoutes.get("/config/subagents", async (_request, reply) => {
      const cfg = getSettings();
      const agentHost = cfg.agent.endpoint || process.env.AGENT_HOST || "http://localhost:5002";

      try {
        const response = await fetch(`${agentHost}/config/subagents`, {
          signal: AbortSignal.timeout(5_000),
        });

        if (!response.ok) {
          return reply.code(response.status).send({
            error: "Unable to load subagents",
          });
        }

        reply.header("Cache-Control", "no-store");
        return response.json();
      } catch {
        return reply.code(502).send({ error: "Unable to reach agent" });
      }
    });

    protectedRoutes.post("/v1/stream", async (request: FastifyRequest<{ Body: StreamRequest }>, reply: FastifyReply) => {
      return handleStreamPost(protectedRoutes, request, reply);
    });

    protectedRoutes.get("/v1/history/:threadId", async (request: FastifyRequest<{ Params: { threadId: string } }>, reply: FastifyReply) => {
      return handleHistoryGet(protectedRoutes, request, reply);
    });

    // Workflow routes — proxy to agent's /api/workflows
    const wfAgentHost = (() => {
      const cfg = getSettings();
      return cfg.agent.endpoint || process.env.AGENT_HOST || "http://localhost:5002";
    })();

    async function proxyWorkflow(request: FastifyRequest, reply: FastifyReply, agentPath: string) {
      if (!getSettings().features.temporal_support_enabled) {
        return reply.code(404).send({ error: "Workflow support is not enabled" });
      }
      try {
        const headers: Record<string, string> = {};
        const accessToken = request.session?.token?.access_token;
        if (accessToken) {
          headers["Authorization"] = `Bearer ${accessToken}`;
        }
        if (request.method !== "GET" && request.method !== "HEAD") {
          headers["Content-Type"] = "application/json";
        }
        const cfg = getSettings();
        const fetchOpts: RequestInit = {
          method: request.method,
          headers,
          signal: AbortSignal.timeout(cfg.agent.timeout_ms),
        };
        if (request.method !== "GET" && request.method !== "HEAD") {
          fetchOpts.body = JSON.stringify(request.body ?? {});
        }
        const resp = await fetch(`${wfAgentHost}${agentPath}`, fetchOpts);
        const data = await resp.text();
        return reply.code(resp.status).header("Content-Type", "application/json").send(data);
      } catch {
        return reply.code(502).send({ error: "Agent unreachable" });
      }
    }

    protectedRoutes.get("/workflows", async (request, reply) => {
      return proxyWorkflow(request, reply, "/api/workflows");
    });

    protectedRoutes.post("/workflows", async (request, reply) => {
      return proxyWorkflow(request, reply, "/api/workflows");
    });

    protectedRoutes.all("/workflows/*", async (request, reply) => {
      const subpath = (request.params as Record<string, string>)["*"] || "";
      if (/(?:^|\/)\.\.(?:\/|$)/.test(decodeURIComponent(subpath))) {
        return reply.code(400).send({ error: "Invalid path" });
      }
      return proxyWorkflow(request, reply, `/api/workflows/${subpath}`);
    });
  });
}

export { apiRoutes };
