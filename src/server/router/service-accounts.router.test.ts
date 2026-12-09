import { createDecipheriv, createHmac, randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serviceAccountRoutes } from "./service-accounts.router.js";

const settings = vi.hoisted(() => ({
  features: { temporal_support_enabled: true },
  agent: { endpoint: "http://agent.test", timeout_ms: 3000 },
}));

vi.mock("../utils/settings.js", () => ({ getSettings: () => settings }));

const path = "/api/schedules/service-accounts";
const key = randomBytes(32);
const credentials = { username: "test-service-user", password: "fixture-🔑" };

describe("service accounts proxy", () => {
  let app: FastifyInstance;
  let role: string | undefined;
  let session: Record<string, unknown> | undefined;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(async () => {
    role = "builders";
    session = undefined;
    settings.features.temporal_support_enabled = true;
    settings.agent.endpoint = "http://agent.test";
    upstream = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", upstream);
    vi.stubEnv("SA_CREDENTIAL_ENCRYPTION_KEY", `${key.toString("base64url")}=`);
    app = Fastify();
    app.addHook("preHandler", async (request) => {
      Object.assign(request, { session: session ?? { role, token: { access_token: "test-token" } } });
    });
    await app.register(serviceAccountRoutes, { prefix: "/api" });
  });

  afterEach(async () => {
    await app.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("blocks users before forwarding a request", async () => {
    role = "users";
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns only account names from the agent", async () => {
    upstream.mockResolvedValue(Response.json([{ sa_name: "reports", ...credentials }]));
    const response = await app.inject({ method: "GET", url: path });
    expect(response.json()).toEqual([{ sa_name: "reports" }]);
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it.each(["POST", "PUT"] as const)("encrypts %s credentials in the agent's Fernet format", async method => {
    upstream.mockResolvedValue(Response.json(credentials, { status: method === "POST" ? 201 : 200 }));
    const url = method === "POST" ? path : `${path}/reports`;
    const response = await app.inject({ method, url, payload: credentials });
    expect(response.json()).toEqual({ sa_name: method === "POST" ? credentials.username : "reports" });
    const [upstreamUrl, options] = upstream.mock.calls[0];
    expect(upstreamUrl).toBe(`http://agent.test${url}`);
    expect(options?.headers).toMatchObject({ Authorization: "Bearer test-token" });

    const body = JSON.parse(String(options?.body));
    expect(Object.keys(body).sort()).toEqual(method === "POST" ? ["ciphertext", "sa_name"] : ["ciphertext"]);
    if (method === "POST") expect(body.sa_name).toBe(credentials.username);
    const token = Buffer.from(body.ciphertext, "base64url");
    const signed = token.subarray(0, -32);
    expect(signed[0]).toBe(0x80);
    expect(token.subarray(-32)).toEqual(createHmac("sha256", key.subarray(0, 16)).update(signed).digest());
    const decipher = createDecipheriv("aes-128-cbc", key.subarray(16), signed.subarray(9, 25));
    const plaintext = Buffer.concat([decipher.update(signed.subarray(25)), decipher.final()]);
    expect(JSON.parse(plaintext.toString("utf8"))).toEqual({
      ...credentials,
      username: method === "POST" ? credentials.username : "reports",
    });
  });

  it("rejects writes if encryption is unconfigured", async () => {
    vi.stubEnv("SA_CREDENTIAL_ENCRYPTION_KEY", "");
    const response = await app.inject({ method: "POST", url: path, payload: credentials });
    expect(response.statusCode).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not forward the raw body of an upstream error", async () => {
    upstream.mockResolvedValue(Response.json({ detail: credentials.password }, { status: 422 }));
    const response = await app.inject({ method: "POST", url: path, payload: credentials });
    expect(response.statusCode).toBe(422);
    expect(response.body).not.toContain(credentials.password);
  });

  it.each([
    [422, "Test connection failed", "Failed to verify this service account. Check the username and password."],
    [422, "Could not decrypt service account credentials", "same encryption key"],
    [503, "Scheduled runs are disabled: LDAP service-account check is not configured", "Configure LDAP"],
  ] as const)("explains known credential errors (%s %s)", async (status, detail, expected) => {
    upstream.mockResolvedValue(Response.json({ detail }, { status }));
    const response = await app.inject({ method: "POST", url: path, payload: credentials });
    expect(response.statusCode).toBe(status);
    expect(response.json().detail).toContain(expected);
  });

  it("deletes the requested service account", async () => {
    upstream.mockResolvedValue(Response.json({ sa_name: "reports", status: "deleted" }));
    const response = await app.inject({ method: "DELETE", url: `${path}/reports` });
    expect(response.statusCode).toBe(200);
    expect(upstream).toHaveBeenCalledWith(`http://agent.test${path}/reports`, expect.objectContaining({ method: "DELETE" }));
  });

  it("hides the API when workflow support is disabled", async () => {
    settings.features.temporal_support_enabled = false;
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ detail: "Service accounts are unavailable." });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("blocks requests without a session role", async () => {
    session = {};
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("forwards without Authorization when the session has no access token", async () => {
    session = { role: "owners" };
    upstream.mockResolvedValue(Response.json([]));
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(200);
    const [, options] = upstream.mock.calls[0];
    expect(options?.headers).toEqual({});
    expect(options?.body).toBeUndefined();
  });

  it.each([
    ["http://agent.test///", undefined, "http://agent.test"],
    ["", "http://env-agent.test/", "http://env-agent.test"],
    ["", undefined, "http://localhost:5002"],
  ])("resolves the agent host from %j / AGENT_HOST=%j", async (endpoint, agentHost, expected) => {
    settings.agent.endpoint = endpoint;
    vi.stubEnv("AGENT_HOST", agentHost);
    upstream.mockResolvedValue(Response.json([]));
    await app.inject({ method: "GET", url: path });
    expect(upstream.mock.calls[0][0]).toBe(`${expected}${path}`);
  });

  it("keeps only valid account names from the agent list", async () => {
    upstream.mockResolvedValue(Response.json([null, { sa_name: 7 }, { sa_name: "Bad Name" }, { sa_name: "ok.name" }]));
    const response = await app.inject({ method: "GET", url: path });
    expect(response.json()).toEqual([{ sa_name: "ok.name" }]);
  });

  it("rejects an account list that is not an array", async () => {
    upstream.mockResolvedValue(Response.json({ sa_name: "reports" }));
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(502);
    expect(response.json().detail).toBe("The agent returned an invalid service account list.");
  });

  it("returns 502 when the agent is unreachable", async () => {
    upstream.mockRejectedValue(new TypeError("fetch failed"));
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(502);
    expect(response.json().detail).toBe("Unable to reach the agent's service account API.");
  });

  it.each([
    [404, "secret body", "The service account endpoint or account could not be found."],
    [418, "secret body", "The agent could not process the service account request."],
  ])("maps upstream %s without reading its body", async (status, body, expected) => {
    upstream.mockResolvedValue(new Response(body, { status }));
    const response = await app.inject({ method: "GET", url: path });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ detail: expected });
  });

  it.each([
    [503, "not json", "The service account store or verification service is unavailable."],
    [422, JSON.stringify({ detail: { nested: true } }), "The agent could not verify the service account credentials."],
    [503, JSON.stringify({ detail: "Secret store unavailable" }), "The agent's service account store is unavailable. Check the agent's vault configuration."],
  ])("falls back to the generic message for unrecognised %s bodies", async (status, body, expected) => {
    upstream.mockResolvedValue(new Response(body, { status }));
    const response = await app.inject({ method: "POST", url: path, payload: credentials });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toEqual({ detail: expected });
  });

  it.each([
    ["POST", path, undefined, "Enter a service account username and password."],
    ["POST", path, { username: 42, password: "pw" }, "Enter a service account username and password."],
    ["POST", path, { username: "   ", password: "pw" }, "Enter a service account username and password."],
    ["POST", path, { username: "reports", password: "" }, "Enter a service account username and password."],
    ["PUT", `${path}/reports`, { password: 5 }, "Enter a new service account password."],
    ["POST", path, { username: "Reports", password: "pw" }, "The username must start with a lowercase letter or digit and use up to 63 lowercase letters, digits, dots, underscores, or hyphens."],
    ["PUT", `${path}/Reports`, { password: "pw" }, "Enter a valid service account name."],
  ] as const)("validates %s %s %j", async (method, url, payload, expected) => {
    const response = await app.inject({ method, url, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ detail: expected });
    expect(upstream).not.toHaveBeenCalled();
  });

  it("trims the username before registering it", async () => {
    upstream.mockResolvedValue(Response.json({}, { status: 201 }));
    const response = await app.inject({ method: "POST", url: path, payload: { ...credentials, username: "  reports  " } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ sa_name: "reports" });
    expect(JSON.parse(String(upstream.mock.calls[0][1]?.body)).sa_name).toBe("reports");
    expect(upstream.mock.calls[0][1]?.headers).toMatchObject({ "Content-Type": "application/json" });
  });

  it("rejects writes if the encryption key is missing or malformed", async () => {
    vi.stubEnv("SA_CREDENTIAL_ENCRYPTION_KEY", undefined);
    expect((await app.inject({ method: "PUT", url: `${path}/reports`, payload: credentials })).statusCode).toBe(503);
    vi.stubEnv("SA_CREDENTIAL_ENCRYPTION_KEY", "short=");
    expect((await app.inject({ method: "POST", url: path, payload: credentials })).statusCode).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("refuses to delete an invalid account name", async () => {
    const response = await app.inject({ method: "DELETE", url: `${path}/Not-Valid` });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ detail: "Enter a valid service account name." });
    expect(upstream).not.toHaveBeenCalled();
  });
});
