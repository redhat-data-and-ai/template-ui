import fastifyPlugin from "fastify-plugin";
import { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { getSettings } from "../utils/settings.js";
import { resolveRole, type UserRole } from "../utils/role-resolver.js";
import { safePostLoginRedirect, decodeJwtPayload } from "../utils/session-identity.js";

function getAgentHost(): string {
  const cfg = getSettings();
  return cfg.agent.endpoint || process.env.AGENT_HOST || "http://localhost:5002";
}

declare module "fastify" {
  interface Session {
    user?: {
      email: string;
      email_verified: boolean;
      family_name: string;
      given_name: string;
      name: string;
      preferred_username: string;
      sub: string;
    };
    token?: {
      access_token: string;
      expires_at: number;
      id_token: string;
      refresh_token: string;
      scope: string;
    };
    redirectUri?: string;
    role?: UserRole;
    roleResolvedAt?: number;
    consentApproved?: boolean;
    consentGrantedAt?: string;
    postConsentRedirect?: string;
  }
}
function headerValue(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** Remove trailing "/" characters (linear-time equivalent of `.replace(/\/+$/, "")`). */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") end--;
  return value.slice(0, end);
}

function getBasePath(): string {
  return stripTrailingSlashes(process.env.BASE_PATH || "");
}

function buildGatewayLoginUrl(request: FastifyRequest): string {
  const basePath = getBasePath();
  const redirectPath = `${basePath}${request.url}` || "/";
  return `/login?redirect=${encodeURIComponent(redirectPath)}`;
}

function shouldSkipAuth(request: FastifyRequest): boolean {
  const path = request.url.split("?")[0];
  return (
    path === "/_health" ||
    path.startsWith("/auth/") ||
    path.startsWith("/dist/") ||
    path === "/favicon.ico" ||
    path === "/login" ||
    path === "/consent" ||
    path === "/api/health/agent" ||
    path === "/sandbox_proxy.html" ||
    path === "/sandbox_proxy.js"
  );
}

function ldapConfigured(): boolean {
  return !!(
    process.env.LDAP_URL &&
    (process.env.LDAP_BIND_DN || process.env.LDAP_BASE_UID) &&
    process.env.LDAP_PASSWORD
  );
}

type SessionUser = NonNullable<FastifyRequest["session"]["user"]>;

/**
 * Derive a uid from a gateway email. For team<sep>uid@domain style emails, the uid is the
 * segment after the last separator. Fall back to the prefix when the suffix is empty
 * (e.g. alice+@domain). Configurable via EMAIL_UID_SEPARATOR (default: "+").
 */
function uidFromEmail(gwEmail: string): string {
  const uidSep = process.env.EMAIL_UID_SEPARATOR || "+";
  const emailLocalPart = gwEmail.split("@")[0] ?? "";
  if (!emailLocalPart.includes(uidSep)) return emailLocalPart;
  return (emailLocalPart.split(uidSep).pop() || emailLocalPart.split(uidSep)[0])!;
}

/** Prefer token claim, then proxy-set uid header, then email local-part as last resort. */
function resolveGatewayUsername(request: FastifyRequest, gwEmail: string): string {
  const gwAuthToken = headerValue(request, "x-auth-access-token");
  const gwPreferredUsername = headerValue(request, "x-auth-user-preferred-username");
  const tokenClaims = gwAuthToken ? decodeJwtPayload(gwAuthToken) : null;
  return (
    (tokenClaims?.preferred_username as string | undefined) ||
    gwPreferredUsername ||
    uidFromEmail(gwEmail)
  );
}

/** Reset session on identity change (email or username). */
function resetSessionOnIdentityChange(
  request: FastifyRequest,
  gwEmail: string,
  preferredUsername: string,
): void {
  const current = request.session.user;
  if (!current) return;
  if (current.email === gwEmail && current.preferred_username === preferredUsername) return;
  request.session.consentApproved = false;
  delete request.session.consentGrantedAt;
  delete request.session.token;
  delete request.session.role;
  delete request.session.roleResolvedAt;
}

function applyGatewayUser(request: FastifyRequest, gwEmail: string): void {
  const gwName = headerValue(request, "x-auth-user-name");
  const gwSub = headerValue(request, "x-auth-user-sub");
  const preferredUsername = resolveGatewayUsername(request, gwEmail);

  resetSessionOnIdentityChange(request, gwEmail, preferredUsername);

  request.session.user = {
    email: gwEmail,
    email_verified: true,
    family_name: gwName?.split(" ").pop() || "",
    given_name: gwName?.split(" ")[0] || "",
    name: gwName || gwEmail,
    preferred_username: preferredUsername,
    sub: gwSub || gwEmail,
  };
}

function createDummyUser() {
  return {
    accessToken: "access-token",
    expiresAt: "2026-10-29T23:20:00.417Z",
    cn: "John Wick",
    displayName: "John",
    email: "johnwick@redhat.com",
    email_verified: false,
    family_name: "Wick",
    givenName: "John",
    given_name: "John",
    mail: "johnwick@redhat.com",
    name: "John Wick",
    preferred_username: "johnwick",
    rhatUUID: "asdsadsad-e194-11ef-a0f1-safdsfds",
    sn: "Wick",
    sub: "1sdsd1ef7-7e0c-4c45-a250-dssdsd"
  };
}

/** AUTH_ENABLED=false: trust gateway headers (or fall back to a dummy user) to populate the session. */
function applyAuthDisabledSession(request: FastifyRequest): void {
  const gwEmail = headerValue(request, "x-auth-user-email");
  const gwToken = headerValue(request, "x-auth-access-token") || headerValue(request, "x-token");

  if (gwEmail) {
    applyGatewayUser(request, gwEmail);
  } else {
    request.session.user = createDummyUser();
  }

  if (gwToken) {
    request.session.token = {
      access_token: gwToken,
      expires_at: Date.now() + 3600_000,
      id_token: "",
      refresh_token: "",
      scope: "openid",
    };
  }

  if (!ldapConfigured()) {
    request.session.role = "owners";
  }

  if (!gwEmail && !request.session.consentApproved) {
    request.session.consentApproved = true;
    request.session.consentGrantedAt = new Date().toISOString();
  }
}

function roleNeedsResolve(request: FastifyRequest): boolean {
  const cacheTtl = Number.parseInt(process.env.LDAP_CACHE_TTL_SECONDS || "300", 10) * 1000;
  return (
    request.session.role === undefined ||
    !request.session.roleResolvedAt ||
    Date.now() - request.session.roleResolvedAt > cacheTtl
  );
}

async function refreshRole(request: FastifyRequest, user: SessionUser): Promise<void> {
  try {
    request.session.role = await resolveRole(
      user.preferred_username || user.email || user.sub,
    );
    request.session.roleResolvedAt = Date.now();
  } catch (err) {
    request.log.error({ err }, "ldap_role_resolution_failed");
    request.session.role = "denied";
  }
}

/** Enforce the user's (already resolved) role. Returns the reply if the request was rejected. */
function rejectByRole(request: FastifyRequest, reply: FastifyReply): FastifyReply | null {
  const role = request.session.role;
  const path = request.url.split("?")[0];

  if (role === "denied" || role == null) {
    return reply.code(403).send({
      error: "access_denied",
      message: "You are not authorized to access this application.",
    });
  }

  if (
    role === "users" &&
    (path.startsWith("/api/proxy/agent/evals") || path === "/eval/dataset")
  ) {
    return reply.code(403).send({
      error: "forbidden",
      message: "Insufficient permissions for this resource.",
    });
  }
  return null;
}

/** Ask the agent whether the user has already consented; updates the session on success. */
async function refreshConsentFromAgent(request: FastifyRequest): Promise<void> {
  const token = request.session.token?.access_token;
  if (!token) return;
  try {
    const resp = await fetch(`${getAgentHost()}/personalization/consent`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (!resp.ok) return;
    const data = (await resp.json()) as { has_consent?: boolean; granted_at?: string };
    if (data.has_consent) {
      request.session.consentApproved = true;
      request.session.consentGrantedAt = data.granted_at;
    }
  } catch { /* agent unreachable — stay with session state */ }
}

/** Block or redirect a request from a user who has not consented. */
function enforceConsent(request: FastifyRequest, reply: FastifyReply): FastifyReply | void {
  const path = request.url.split("?")[0];
  if (path === "/consent") return;
  if (path.startsWith("/api/") || path.startsWith("/v1/")) {
    return reply.code(403).send({ error: "consent_required", message: "User consent is required" });
  }
  request.session.postConsentRedirect = safePostLoginRedirect(request.url);
  return reply.redirect(`${getBasePath()}/consent`);
}

async function authCheck(
  instance: FastifyInstance,
  _options: Record<string, unknown>,
) {
  const rl = getSettings().security.rate_limit;
  if (rl.enabled) {
    await instance.register(import("@fastify/rate-limit"), {
      max: rl.max,
      timeWindow: rl.window,
    });
  }

  instance.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (shouldSkipAuth(request)) {
      return;
    }

    if (process.env.AUTH_ENABLED === "false") {
      applyAuthDisabledSession(request);
    }

    const user = request.session?.user;
    if (!user) {
      request.session.redirectUri = request.url;
      return reply.redirect(buildGatewayLoginUrl(request));
    }

    if (process.env.AUTH_ENABLED !== "false" || ldapConfigured()) {
      if (roleNeedsResolve(request)) {
        await refreshRole(request, user);
      }
      const denied = rejectByRole(request, reply);
      if (denied) return denied;
    }

    if (!request.session.consentApproved) {
      await refreshConsentFromAgent(request);
    }

    if (!request.session.consentApproved) {
      return enforceConsent(request, reply);
    }
  });
}

export default fastifyPlugin(authCheck);
