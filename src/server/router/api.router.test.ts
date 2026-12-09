import Fastify, { FastifyInstance } from "fastify";
import fp from "fastify-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ current: {} as any }));
vi.mock("../utils/settings.js", () => ({ getSettings: () => settings.current }));

const agent = vi.hoisted(() => ({
  handleStreamPost: vi.fn(),
  handleHistoryGet: vi.fn(),
}));
vi.mock("../controllers/v1/agent.js", () => agent);

// Stand-in auth gate: blocks protected routes unless the test opts in with a header.
vi.mock("../plugins/auth-check.plugin.js", async () => {
  const { default: fastifyPlugin } = await import("fastify-plugin");
  return {
    default: fastifyPlugin(async (instance: any) => {
      instance.addHook("preHandler", async (request: any, reply: any) => {
        if (request.headers["x-test-auth"] !== "ok") {
          return reply.code(401).send({ error: "blocked-by-auth-check" });
        }
      });
    }),
  };
});

import { apiRoutes } from "./api.router.js";

const ENV_KEYS = [
  "APP_VERSION",
  "BUILD_HASH",
  "BUILD_TIME",
  "ENVIRONMENT",
  "ANNOUNCEMENT_MESSAGE",
  "ANNOUNCEMENT_TYPE",
  "AGENT_HOST",
  "AUTH_ENABLED",
];

function baseSettings() {
  return {
    branding: { title: "Deep Agent", colors: { light: {}, dark: {} } },
    features: { memory_enabled: true, debug_mode_default: false },
    agent: { endpoint: "http://agent.test" },
    announcement: { enabled: false, message: "", type: "info" },
  };
}

interface BuildOptions {
  session?: Record<string, unknown> | null;
  opa?: { violations: Array<{ message: string }>; loaded: boolean };
}

async function buildApp(opts: BuildOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest("session", null as any);
  app.addHook("onRequest", async (request) => {
    (request as any).session = opts.session ?? null;
  });
  if (opts.opa) {
    const { violations, loaded } = opts.opa;
    await app.register(
      fp(async (instance) => {
        instance.decorate("opa", {
          evaluate: () => violations,
          engine: { isLoaded: () => loaded } as any,
        });
      }),
    );
  }
  await app.register(apiRoutes, { prefix: "/api" });
  await app.ready();
  return app;
}

describe("apiRoutes", () => {
  let app: FastifyInstance | undefined;
  const saved: Record<string, string | undefined> = {};
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    for (const k of ENV_KEYS) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
    settings.current = baseSettings();
    agent.handleStreamPost.mockReset();
    agent.handleHistoryGet.mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllGlobals();
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  describe("GET /api/health", () => {
    it("returns ok with an ISO timestamp", async () => {
      app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/health" });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.status).toBe("ok");
      expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
    });
  });

  describe("GET /api/version", () => {
    it("returns defaults when build env vars are unset", async () => {
      app = await buildApp();
      const body = (await app.inject({ method: "GET", url: "/api/version" })).json();
      expect(body).toMatchObject({ version: "0.0.0", buildHash: "dev", environment: "production" });
      expect(typeof body.buildTime).toBe("string");
    });

    it("reports build metadata from env vars", async () => {
      Object.assign(process.env, {
        APP_VERSION: "1.2.3",
        BUILD_HASH: "abc123",
        BUILD_TIME: "2026-12-01T00:00:00Z",
        ENVIRONMENT: "staging",
      });
      app = await buildApp();
      const body = (await app.inject({ method: "GET", url: "/api/version" })).json();
      expect(body).toEqual({
        version: "1.2.3",
        buildHash: "abc123",
        buildTime: "2026-12-01T00:00:00Z",
        environment: "staging",
      });
    });
  });

  describe("GET /api/announcement", () => {
    it("is disabled by default", async () => {
      app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/announcement" });
      expect(res.json()).toEqual({ enabled: false });
    });

    it("is disabled when enabled in config but the message is empty", async () => {
      settings.current.announcement = { enabled: true, message: "", type: "info" };
      app = await buildApp();
      expect((await app.inject({ method: "GET", url: "/api/announcement" })).json()).toEqual({ enabled: false });
    });

    it("returns the configured announcement", async () => {
      settings.current.announcement = { enabled: true, message: "Maintenance tonight", type: "warning" };
      app = await buildApp();
      expect((await app.inject({ method: "GET", url: "/api/announcement" })).json()).toEqual({
        enabled: true,
        message: "Maintenance tonight",
        type: "warning",
      });
    });

    it("lets ANNOUNCEMENT_MESSAGE/TYPE force an announcement on", async () => {
      process.env.ANNOUNCEMENT_MESSAGE = "From env";
      process.env.ANNOUNCEMENT_TYPE = "danger";
      app = await buildApp();
      expect((await app.inject({ method: "GET", url: "/api/announcement" })).json()).toEqual({
        enabled: true,
        message: "From env",
        type: "danger",
      });
    });
  });

  describe("config endpoints", () => {
    it("serves branding and features with no-store caching", async () => {
      app = await buildApp();
      const branding = await app.inject({ method: "GET", url: "/api/config/branding" });
      expect(branding.json()).toEqual(settings.current.branding);
      expect(branding.headers["cache-control"]).toBe("no-store");

      const features = await app.inject({ method: "GET", url: "/api/config/features" });
      expect(features.json()).toEqual(settings.current.features);
      expect(features.headers["cache-control"]).toBe("no-store");
    });

    it("reports compliance as disabled when the OPA plugin is not registered", async () => {
      app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/config/compliance" });
      expect(res.json()).toEqual({ enabled: false, violations: [] });
    });

    it("reports compliant when OPA finds no violations", async () => {
      app = await buildApp({ opa: { violations: [], loaded: true } });
      const res = await app.inject({ method: "GET", url: "/api/config/compliance" });
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toEqual({ enabled: true, loaded: true, violations: [], compliant: true });
    });

    it("reports violations from OPA", async () => {
      const violations = [{ message: "debug mode not allowed" }];
      app = await buildApp({ opa: { violations, loaded: false } });
      const res = await app.inject({ method: "GET", url: "/api/config/compliance" });
      expect(res.json()).toEqual({ enabled: true, loaded: false, violations, compliant: false });
    });
  });

  describe("GET /api/config/agent-structure", () => {
    it("proxies the agent's structure from the configured endpoint", async () => {
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ subagents: ["a"] }) });
      app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/config/agent-structure" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toEqual({ subagents: ["a"] });
      expect(fetchMock.mock.calls[0][0]).toBe("http://agent.test/config/agent-structure");
    });

    it("falls back to AGENT_HOST, then localhost:5002", async () => {
      settings.current.agent.endpoint = "";
      process.env.AGENT_HOST = "http://env-agent:7000";
      fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({}) });
      app = await buildApp();
      await app.inject({ method: "GET", url: "/api/config/agent-structure" });
      expect(fetchMock.mock.calls[0][0]).toBe("http://env-agent:7000/config/agent-structure");

      delete process.env.AGENT_HOST;
      await app.inject({ method: "GET", url: "/api/config/agent-structure" });
      expect(fetchMock.mock.calls[1][0]).toBe("http://localhost:5002/config/agent-structure");
    });

    it("passes through the agent's error status", async () => {
      fetchMock.mockResolvedValue({ ok: false, status: 404, json: async () => ({}) });
      app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/config/agent-structure" });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: "Unable to load agent structure" });
    });

    it("returns 502 when the agent is unreachable", async () => {
      fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
      app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/config/agent-structure" });
      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual({ error: "Unable to reach agent" });
    });
  });

  describe("GET /api/me", () => {
    it("returns the session user and role", async () => {
      app = await buildApp({
        session: {
          user: { preferred_username: "jdoe", email: "jdoe@example.com", name: "Jane Doe" },
          token: { access_token: "tok" },
          role: "builders",
        },
      });
      const res = await app.inject({ method: "GET", url: "/api/me" });
      expect(res.statusCode).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toMatchObject({
        preferred_username: "jdoe",
        email: "jdoe@example.com",
        displayName: "Jane Doe",
        accessToken: "tok",
        userRole: "builders",
      });
    });

    it("returns a null role when the session has none", async () => {
      app = await buildApp({ session: { user: { preferred_username: "jdoe" } } });
      const res = await app.inject({ method: "GET", url: "/api/me" });
      expect(res.json().userRole).toBeNull();
    });

    it("returns the local dev user when auth is disabled", async () => {
      process.env.AUTH_ENABLED = "false";
      app = await buildApp();
      const res = await app.inject({ method: "GET", url: "/api/me" });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        preferred_username: "johnwick",
        email: "johnwick@redhat.com",
        displayName: "John",
        userRole: null,
      });
    });

    it("returns 401 when there is no session user", async () => {
      app = await buildApp({ session: {} });
      const res = await app.inject({ method: "GET", url: "/api/me" });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: "unauthenticated" });
    });
  });

  describe("protected routes", () => {
    it("runs auth-check before the stream and history handlers", async () => {
      app = await buildApp();
      const stream = await app.inject({ method: "POST", url: "/api/v1/stream", payload: { message: "hi" } });
      const history = await app.inject({ method: "GET", url: "/api/v1/history/t1" });
      expect(stream.statusCode).toBe(401);
      expect(history.statusCode).toBe(401);
      expect(agent.handleStreamPost).not.toHaveBeenCalled();
      expect(agent.handleHistoryGet).not.toHaveBeenCalled();
    });

    it("delegates POST /api/v1/stream to handleStreamPost", async () => {
      agent.handleStreamPost.mockImplementation(async (_f, request, reply) =>
        reply.code(202).send({ echoed: request.body.message }),
      );
      app = await buildApp();
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/stream",
        headers: { "x-test-auth": "ok" },
        payload: { message: "hello", thread_id: "t", session_id: "s", user_id: "u" },
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ echoed: "hello" });
      expect(agent.handleStreamPost).toHaveBeenCalledTimes(1);
    });

    it("delegates GET /api/v1/history/:threadId to handleHistoryGet", async () => {
      agent.handleHistoryGet.mockImplementation(async (_f, request) => ({ thread: request.params.threadId }));
      app = await buildApp();
      const res = await app.inject({
        method: "GET",
        url: "/api/v1/history/thread-42",
        headers: { "x-test-auth": "ok" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ thread: "thread-42" });
    });
  });
});
