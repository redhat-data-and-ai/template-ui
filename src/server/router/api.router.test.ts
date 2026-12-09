import Fastify, { type FastifyInstance } from "fastify";
import fastifyPlugin from "fastify-plugin";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  settings: {
    features: { temporal_support_enabled: true },
    agent: { endpoint: "http://agent.test", timeout_ms: 3000 },
  },
  session: {} as Record<string, unknown>,
}));

vi.mock("../utils/settings.js", () => ({ getSettings: () => state.settings }));
vi.mock("../controllers/v1/agent.js", () => ({
  handleHistoryGet: vi.fn(),
  handleStreamPost: vi.fn(),
}));
vi.mock("../plugins/auth-check.plugin.js", () => ({
  default: fastifyPlugin(async (instance: FastifyInstance) => {
    instance.addHook("preHandler", async (request) => {
      Object.assign(request, { session: state.session });
    });
  }),
}));

const { apiRoutes } = await import("./api.router.js");

describe("workflow proxy routes", () => {
  let app: FastifyInstance;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;

  async function start() {
    app = Fastify();
    await app.register(apiRoutes, { prefix: "/api" });
  }

  beforeEach(async () => {
    state.settings.features.temporal_support_enabled = true;
    state.settings.agent.endpoint = "http://agent.test";
    state.session = { token: { access_token: "test-token" } };
    upstream = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal("fetch", upstream);
    await start();
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("returns 404 without calling the agent when workflow support is disabled", async () => {
    state.settings.features.temporal_support_enabled = false;
    const response = await app.inject({ method: "GET", url: "/api/workflows" });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: "Workflow support is not enabled" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("lists workflows with the session token and no request body", async () => {
    upstream.mockResolvedValue(new Response('[{"name":"report"}]', { status: 200 }));
    const response = await app.inject({ method: "GET", url: "/api/workflows" });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    expect(response.json()).toEqual([{ name: "report" }]);
    const [url, options] = upstream.mock.calls[0];
    expect(url).toBe("http://agent.test/api/workflows");
    expect(options).toMatchObject({ method: "GET", headers: { Authorization: "Bearer test-token" } });
    expect(options?.body).toBeUndefined();
    expect(options?.signal).toBeInstanceOf(AbortSignal);
  });

  it("does not send a body or content type for HEAD requests", async () => {
    state.session = {};
    await app.inject({ method: "HEAD", url: "/api/workflows/report" });
    const [url, options] = upstream.mock.calls[0];
    expect(url).toBe("http://agent.test/api/workflows/report");
    expect(options).toMatchObject({ method: "HEAD", headers: {} });
    expect(options?.body).toBeUndefined();
  });

  it("forwards the JSON body when creating a workflow and relays the agent status", async () => {
    upstream.mockResolvedValue(new Response('{"name":"report"}', { status: 201 }));
    const response = await app.inject({ method: "POST", url: "/api/workflows", payload: { name: "report" } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ name: "report" });
    const [, options] = upstream.mock.calls[0];
    expect(options).toMatchObject({
      method: "POST",
      headers: { Authorization: "Bearer test-token", "Content-Type": "application/json" },
      body: JSON.stringify({ name: "report" }),
    });
  });

  it("sends an empty JSON object when a write has no body", async () => {
    state.session = {};
    await app.inject({ method: "DELETE", url: "/api/workflows/report" });
    const [url, options] = upstream.mock.calls[0];
    expect(url).toBe("http://agent.test/api/workflows/report");
    expect(options).toMatchObject({ method: "DELETE", headers: { "Content-Type": "application/json" }, body: "{}" });
  });

  it("proxies nested workflow paths and an empty subpath", async () => {
    await app.inject({ method: "GET", url: "/api/workflows/report/runs" });
    await app.inject({ method: "GET", url: "/api/workflows/" });
    expect(upstream.mock.calls.map(([url]) => url)).toEqual([
      "http://agent.test/api/workflows/report/runs",
      "http://agent.test/api/workflows/",
    ]);
  });

  it.each(["/api/workflows/..%2Fadmin", "/api/workflows/report%2F..%2Fother"])("rejects path traversal in %s", async (url) => {
    const response = await app.inject({ method: "GET", url });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: "Invalid path" });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns 502 when the agent is unreachable", async () => {
    upstream.mockRejectedValue(new TypeError("fetch failed"));
    const response = await app.inject({ method: "GET", url: "/api/workflows" });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toEqual({ error: "Agent unreachable" });
  });

  it.each([
    ["", "http://env-agent.test", "http://env-agent.test"],
    ["", undefined, "http://localhost:5002"],
  ])("falls back to AGENT_HOST or the default host (endpoint=%j, AGENT_HOST=%j)", async (endpoint, agentHost, expected) => {
    await app.close();
    state.settings.agent.endpoint = endpoint;
    vi.stubEnv("AGENT_HOST", agentHost);
    await start();
    await app.inject({ method: "GET", url: "/api/workflows" });
    expect(upstream.mock.calls[0][0]).toBe(`${expected}/api/workflows`);
  });
});
