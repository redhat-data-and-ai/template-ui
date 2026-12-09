import Fastify, { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockSettings = {
  agent: { endpoint: "" as string },
  security: { rate_limit: { enabled: false, max: 100, window: "1 minute" } },
};

vi.mock("../utils/settings.js", () => ({
  getSettings: () => mockSettings,
}));

const resolveRole = vi.hoisted(() => vi.fn());
vi.mock("../utils/role-resolver.js", () => ({ resolveRole }));

import authCheckPlugin from "./auth-check.plugin.js";

type FakeSession = Record<string, any>;

const ENV_KEYS = [
  "AUTH_ENABLED",
  "AGENT_HOST",
  "BASE_PATH",
  "LDAP_URL",
  "LDAP_BIND_DN",
  "LDAP_BASE_UID",
  "LDAP_PASSWORD",
  "LDAP_CACHE_TTL_SECONDS",
  "EMAIL_UID_SEPARATOR",
];

function jwt(claims: Record<string, unknown>): string {
  return `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
}

function consentResponse(ok: boolean, body: unknown) {
  return { ok, status: ok ? 200 : 500, json: async () => body };
}

const signedInUser = {
  email: "jdoe@example.com",
  email_verified: true,
  family_name: "Doe",
  given_name: "Jane",
  name: "Jane Doe",
  preferred_username: "jdoe",
  sub: "sub-1",
};

describe("auth-check plugin", () => {
  let app: FastifyInstance | undefined;
  let session: FakeSession;
  let fetchMock: ReturnType<typeof vi.fn>;
  const savedEnv: Record<string, string | undefined> = {};

  async function buildApp(initial: FakeSession = {}): Promise<FastifyInstance> {
    session = initial;
    const instance = Fastify({ logger: false });
    instance.decorateRequest("session", null as any);
    instance.addHook("onRequest", async (request) => {
      (request as any).session = session;
    });
    await instance.register(authCheckPlugin);
    instance.get("/*", async () => ({ ok: true }));
    await instance.ready();
    app = instance;
    return instance;
  }

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    mockSettings.agent.endpoint = "http://agent.test";
    mockSettings.security.rate_limit.enabled = false;
    resolveRole.mockReset().mockResolvedValue("owners");
    fetchMock = vi.fn().mockResolvedValue(consentResponse(true, { has_consent: false }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllGlobals();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  describe("public paths", () => {
    it.each([
      "/_health",
      "/auth/callback?code=1",
      "/dist/app.js",
      "/favicon.ico",
      "/login",
      "/consent",
      "/api/health/agent",
      "/sandbox_proxy.html",
      "/sandbox_proxy.js",
    ])("lets %s through without a session", async (url) => {
      await buildApp({});
      const res = await app!.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true });
    });
  });

  describe("unauthenticated requests", () => {
    it("redirects to the gateway login with the original path and remembers it", async () => {
      await buildApp({});
      const res = await app!.inject({ method: "GET", url: "/chat?thread=1" });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe(`/login?redirect=${encodeURIComponent("/chat?thread=1")}`);
      expect(session.redirectUri).toBe("/chat?thread=1");
    });

    it("prefixes BASE_PATH (minus trailing slashes) onto the login redirect", async () => {
      process.env.BASE_PATH = "/ui///";
      await buildApp({});
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.headers.location).toBe(`/login?redirect=${encodeURIComponent("/ui/chat")}`);
    });
  });

  describe("role enforcement (AUTH_ENABLED unset)", () => {
    it("resolves the role on first request and allows consented users", async () => {
      await buildApp({ user: { ...signedInUser }, consentApproved: true });
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.statusCode).toBe(200);
      expect(resolveRole).toHaveBeenCalledWith("jdoe");
      expect(session.role).toBe("owners");
      expect(typeof session.roleResolvedAt).toBe("number");
    });

    it("falls back to email then sub as the role lookup id", async () => {
      await buildApp({ user: { ...signedInUser, preferred_username: "" }, consentApproved: true });
      await app!.inject({ method: "GET", url: "/chat" });
      expect(resolveRole).toHaveBeenLastCalledWith("jdoe@example.com");

      session = { user: { ...signedInUser, preferred_username: "", email: "" }, consentApproved: true };
      await app!.inject({ method: "GET", url: "/chat" });
      expect(resolveRole).toHaveBeenLastCalledWith("sub-1");
    });

    it("reuses a cached role within LDAP_CACHE_TTL_SECONDS and refreshes after it", async () => {
      process.env.LDAP_CACHE_TTL_SECONDS = "60";
      await buildApp({
        user: { ...signedInUser },
        consentApproved: true,
        role: "builders",
        roleResolvedAt: Date.now(),
      });
      await app!.inject({ method: "GET", url: "/chat" });
      expect(resolveRole).not.toHaveBeenCalled();

      session.roleResolvedAt = Date.now() - 61_000;
      await app!.inject({ method: "GET", url: "/chat" });
      expect(resolveRole).toHaveBeenCalledTimes(1);
    });

    it("re-resolves when the role is set but roleResolvedAt is missing", async () => {
      await buildApp({ user: { ...signedInUser }, consentApproved: true, role: "users" });
      await app!.inject({ method: "GET", url: "/chat" });
      expect(resolveRole).toHaveBeenCalledTimes(1);
    });

    it("returns 403 access_denied for a denied role", async () => {
      resolveRole.mockResolvedValue("denied");
      await buildApp({ user: { ...signedInUser }, consentApproved: true });
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({
        error: "access_denied",
        message: "You are not authorized to access this application.",
      });
    });

    it("denies access when role resolution throws", async () => {
      resolveRole.mockRejectedValue(new Error("ldap down"));
      await buildApp({ user: { ...signedInUser }, consentApproved: true });
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("access_denied");
      expect(session.role).toBe("denied");
    });

    it.each(["/api/proxy/agent/evals/run", "/eval/dataset?x=1"])(
      "forbids plain users from %s",
      async (url) => {
        resolveRole.mockResolvedValue("users");
        await buildApp({ user: { ...signedInUser }, consentApproved: true });
        const res = await app!.inject({ method: "GET", url });
        expect(res.statusCode).toBe(403);
        expect(res.json()).toEqual({
          error: "forbidden",
          message: "Insufficient permissions for this resource.",
        });
      },
    );

    it("lets plain users reach ordinary pages", async () => {
      resolveRole.mockResolvedValue("users");
      await buildApp({ user: { ...signedInUser }, consentApproved: true });
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.statusCode).toBe(200);
    });

    it("lets privileged users reach eval routes", async () => {
      resolveRole.mockResolvedValue("builders");
      await buildApp({ user: { ...signedInUser }, consentApproved: true });
      const res = await app!.inject({ method: "GET", url: "/eval/dataset" });
      expect(res.statusCode).toBe(200);
    });
  });

  describe("consent", () => {
    it("asks the agent about consent and lets the user through when it was granted", async () => {
      fetchMock.mockResolvedValue(consentResponse(true, { has_consent: true, granted_at: "2026-01-01T00:00:00Z" }));
      await buildApp({ user: { ...signedInUser }, token: { access_token: "tok" } });
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.statusCode).toBe(200);
      expect(fetchMock).toHaveBeenCalledWith(
        "http://agent.test/personalization/consent",
        expect.objectContaining({ headers: { Authorization: "Bearer tok" } }),
      );
      expect(session.consentApproved).toBe(true);
      expect(session.consentGrantedAt).toBe("2026-01-01T00:00:00Z");
    });

    it("uses AGENT_HOST then localhost when no agent endpoint is configured", async () => {
      mockSettings.agent.endpoint = "";
      process.env.AGENT_HOST = "http://env-agent:1";
      await buildApp({ user: { ...signedInUser }, token: { access_token: "tok" } });
      await app!.inject({ method: "GET", url: "/chat" });
      expect(fetchMock.mock.calls[0][0]).toBe("http://env-agent:1/personalization/consent");

      delete process.env.AGENT_HOST;
      await app!.inject({ method: "GET", url: "/chat" });
      expect(fetchMock.mock.calls[1][0]).toBe("http://localhost:5002/personalization/consent");
    });

    it("redirects pages to /consent and remembers where to return", async () => {
      process.env.BASE_PATH = "/ui/";
      await buildApp({ user: { ...signedInUser }, token: { access_token: "tok" } });
      const res = await app!.inject({ method: "GET", url: "/chat?thread=7" });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("/ui/consent");
      expect(session.postConsentRedirect).toBe("/chat?thread=7");
    });

    it.each(["/api/threads", "/v1/stream"])("returns 403 consent_required for %s", async (url) => {
      await buildApp({ user: { ...signedInUser }, token: { access_token: "tok" } });
      const res = await app!.inject({ method: "GET", url });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: "consent_required", message: "User consent is required" });
    });

    it("does not call the agent without an access token", async () => {
      await buildApp({ user: { ...signedInUser } });
      const res = await app!.inject({ method: "GET", url: "/api/threads" });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(403);
    });

    it("keeps requiring consent when the agent responds with an error", async () => {
      fetchMock.mockResolvedValue(consentResponse(false, { has_consent: true }));
      await buildApp({ user: { ...signedInUser }, token: { access_token: "tok" } });
      const res = await app!.inject({ method: "GET", url: "/api/threads" });
      expect(res.statusCode).toBe(403);
      expect(session.consentApproved).toBeUndefined();
    });

    it("keeps requiring consent when the agent is unreachable", async () => {
      fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
      await buildApp({ user: { ...signedInUser }, token: { access_token: "tok" } });
      const res = await app!.inject({ method: "GET", url: "/api/threads" });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("consent_required");
    });

    it("does not re-check with the agent when the session already has consent", async () => {
      await buildApp({ user: { ...signedInUser }, token: { access_token: "tok" }, consentApproved: true });
      await app!.inject({ method: "GET", url: "/chat" });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("AUTH_ENABLED=false", () => {
    beforeEach(() => {
      process.env.AUTH_ENABLED = "false";
    });

    it("signs in a dummy owner with auto-consent when no gateway headers are present", async () => {
      await buildApp({});
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.statusCode).toBe(200);
      expect(session.user.preferred_username).toBe("johnwick");
      expect(session.role).toBe("owners");
      expect(session.consentApproved).toBe(true);
      expect(typeof session.consentGrantedAt).toBe("string");
      expect(session.token).toBeUndefined();
      expect(resolveRole).not.toHaveBeenCalled();
    });

    it("keeps an existing consent timestamp for the dummy user", async () => {
      await buildApp({ consentApproved: true, consentGrantedAt: "earlier" });
      await app!.inject({ method: "GET", url: "/chat" });
      expect(session.consentGrantedAt).toBe("earlier");
    });

    it("builds the session user from gateway headers and stores the gateway token", async () => {
      const token = jwt({ preferred_username: "jane.claim" });
      await buildApp({ consentApproved: true });
      const res = await app!.inject({
        method: "GET",
        url: "/chat",
        headers: {
          "x-auth-user-email": "jane@example.com",
          "x-auth-user-name": "Jane Q Public",
          "x-auth-user-sub": "gw-sub",
          "x-auth-access-token": token,
        },
      });
      expect(res.statusCode).toBe(200);
      expect(session.user).toEqual({
        email: "jane@example.com",
        email_verified: true,
        family_name: "Public",
        given_name: "Jane",
        name: "Jane Q Public",
        preferred_username: "jane.claim",
        sub: "gw-sub",
      });
      expect(session.token).toMatchObject({ access_token: token, id_token: "", scope: "openid" });
      expect(session.token.expires_at).toBeGreaterThan(Date.now());
    });

    it("falls back to the x-token header and email-derived defaults", async () => {
      await buildApp({ consentApproved: true });
      await app!.inject({
        method: "GET",
        url: "/chat",
        headers: { "x-auth-user-email": "plain@example.com", "x-token": "opaque" },
      });
      expect(session.user).toMatchObject({
        family_name: "",
        given_name: "",
        name: "plain@example.com",
        preferred_username: "plain",
        sub: "plain@example.com",
      });
      expect(session.token.access_token).toBe("opaque");
    });

    it("prefers the preferred-username header over the email when the token has no claim", async () => {
      await buildApp({ consentApproved: true });
      await app!.inject({
        method: "GET",
        url: "/chat",
        headers: {
          "x-auth-user-email": "team+jane@example.com",
          "x-auth-user-preferred-username": "jane-header",
          "x-auth-access-token": "not-a-jwt",
        },
      });
      expect(session.user.preferred_username).toBe("jane-header");
    });

    it.each([
      ["team+jane@example.com", undefined, "jane"],
      ["alice+@example.com", undefined, "alice"],
      ["ops~bob@example.com", "~", "bob"],
    ])("derives the uid from %s (separator %s)", async (email, sep, expected) => {
      if (sep) process.env.EMAIL_UID_SEPARATOR = sep;
      await buildApp({ consentApproved: true });
      await app!.inject({ method: "GET", url: "/chat", headers: { "x-auth-user-email": email } });
      expect(session.user.preferred_username).toBe(expected);
    });

    it("does not auto-consent gateway users", async () => {
      await buildApp({});
      const res = await app!.inject({
        method: "GET",
        url: "/api/threads",
        headers: { "x-auth-user-email": "jane@example.com" },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("consent_required");
    });

    it("resets consent, token and role when the gateway identity changes", async () => {
      await buildApp({
        user: { ...signedInUser },
        consentApproved: true,
        consentGrantedAt: "then",
        token: { access_token: "old" },
        role: "owners",
        roleResolvedAt: 1,
      });
      const res = await app!.inject({
        method: "GET",
        url: "/chat",
        headers: { "x-auth-user-email": "someone.else@example.com" },
      });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe("/consent");
      expect(session.consentApproved).toBe(false);
      expect(session.consentGrantedAt).toBeUndefined();
      expect(session.token).toBeUndefined();
      expect(session.roleResolvedAt).toBeUndefined();
      // No LDAP configured → owners is reassigned for local dev
      expect(session.role).toBe("owners");
    });

    it("keeps session state when the gateway identity is unchanged", async () => {
      await buildApp({
        user: { ...signedInUser },
        consentApproved: true,
        consentGrantedAt: "then",
      });
      await app!.inject({
        method: "GET",
        url: "/chat",
        headers: {
          "x-auth-user-email": signedInUser.email,
          "x-auth-user-preferred-username": signedInUser.preferred_username,
        },
      });
      expect(session.consentApproved).toBe(true);
      expect(session.consentGrantedAt).toBe("then");
    });

    it.each([
      ["LDAP_BIND_DN", { LDAP_BIND_DN: "uid=svc,dc=example,dc=com" }],
      ["LDAP_BASE_UID", { LDAP_BASE_UID: "svc" }],
    ])("resolves roles through LDAP when it is configured (%s)", async (_label, extra) => {
      Object.assign(process.env, { LDAP_URL: "ldaps://ldap.example.com", LDAP_PASSWORD: "pw", ...extra });
      resolveRole.mockResolvedValue("denied");
      await buildApp({});
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(resolveRole).toHaveBeenCalledWith("johnwick");
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe("access_denied");
    });

    it("treats LDAP as unconfigured without a password", async () => {
      Object.assign(process.env, { LDAP_URL: "ldaps://ldap.example.com", LDAP_BIND_DN: "uid=svc" });
      await buildApp({});
      const res = await app!.inject({ method: "GET", url: "/chat" });
      expect(res.statusCode).toBe(200);
      expect(resolveRole).not.toHaveBeenCalled();
      expect(session.role).toBe("owners");
    });
  });

  describe("rate limiting", () => {
    it("registers @fastify/rate-limit when enabled in settings", async () => {
      mockSettings.security.rate_limit = { enabled: true, max: 2, window: "1 minute" };
      process.env.AUTH_ENABLED = "false";
      await buildApp({});
      const statuses: number[] = [];
      for (let i = 0; i < 3; i++) {
        statuses.push((await app!.inject({ method: "GET", url: "/chat" })).statusCode);
      }
      expect(statuses).toEqual([200, 200, 429]);
      mockSettings.security.rate_limit.enabled = false;
    });
  });
});
