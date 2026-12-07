import { createDecipheriv, createHmac, randomBytes } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serviceAccountRoutes } from "./service-accounts.router.js";

vi.mock("../utils/settings.js", () => ({
  getSettings: () => ({
    features: { temporal_support_enabled: true },
    agent: { endpoint: "http://agent.test", timeout_ms: 3000 },
  }),
}));

const path = "/api/schedules/service-accounts";
const key = randomBytes(32);
const credentials = { username: "test-service-user", password: "fixture-🔑" };

describe("service accounts proxy", () => {
  let app: FastifyInstance;
  let role: string;
  let upstream: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(async () => {
    role = "builders";
    upstream = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", upstream);
    vi.stubEnv("SA_CREDENTIAL_ENCRYPTION_KEY", `${key.toString("base64url")}=`);
    app = Fastify();
    app.addHook("preHandler", async (request) => {
      Object.assign(request, { session: { role, token: { access_token: "test-token" } } });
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
});
