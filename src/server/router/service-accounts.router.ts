import { createCipheriv, createHmac, randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { PRIVILEGED_ROLES } from "../utils/ldap-client.js";
import { getSettings } from "../utils/settings.js";

const agentPath = "/api/schedules/service-accounts";
const validName = /^[a-z0-9][a-z0-9._-]{0,62}$/;
type Credentials = { username?: string; password?: string };
type EncryptedCredentials = { sa_name?: string; ciphertext: string };
type AccountParams = { name: string };

function encryptCredentials(key: Buffer, username: string, password: string): string {
  // Fernet v1: version, timestamp, IV, AES-CBC ciphertext, then HMAC-SHA256.
  const header = Buffer.alloc(9);
  header[0] = 0x80;
  header.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)), 1);
  const iv = randomBytes(16);
  // AES-CBC is required by the Fernet format the agent decrypts; the HMAC below authenticates it.
  const cipher = createCipheriv("aes-128-cbc", key.subarray(16), iv); // NOSONAR: Fernet requires AES-CBC; HMAC-SHA256 makes it authenticated
  const payload = Buffer.concat([
    header, iv, cipher.update(JSON.stringify({ username, password }), "utf8"), cipher.final(),
  ]);
  const signature = createHmac("sha256", key.subarray(0, 16)).update(payload).digest();
  return Buffer.concat([payload, signature]).toString("base64").replaceAll("+", "-").replaceAll("/", "_");
}

const agentErrors: Record<number, string> = {
  400: "The service account request is invalid.",
  401: "Your session has expired. Sign in again.",
  403: "You do not have access to this service account.",
  404: "The service account endpoint or account could not be found.",
  409: "A service account with that name already exists.",
  422: "The agent could not verify the service account credentials.",
  429: "Too many credential requests. Try again later.",
  503: "The service account store or verification service is unavailable.",
};

// Translate only known agent errors. An upstream body may contain secrets.
const agentCredentialErrors = new Map([
  ["422:Test connection failed", "Failed to verify this service account. Check the username and password."],
  ["422:Personal credentials are not allowed. Use a service account.", "That login is not recognized as a service account. Use a registered organization service account."],
  ["422:Could not decrypt service account credentials", "The agent could not decrypt the credentials. Check that the UI and agent use the same encryption key."],
  ["503:Scheduled runs are disabled: LDAP service-account check is not configured", "Configure LDAP on the agent so it can verify service accounts."],
  ["503:Secret store unavailable", "The agent's service account store is unavailable. Check the agent's vault configuration."],
]);

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === "/") end--;
  return url.slice(0, end);
}

async function forward(request: FastifyRequest, reply: FastifyReply, name?: string, body?: EncryptedCredentials) {
  const cfg = getSettings();
  const host = stripTrailingSlashes(cfg.agent.endpoint || process.env.AGENT_HOST || "http://localhost:5002");
  const headers: Record<string, string> = {};
  const accessToken = request.session?.token?.access_token;
  if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
  if (body) headers["Content-Type"] = "application/json";

  try {
    const accountPath = name ? `/${encodeURIComponent(name)}` : "";
    const response = await fetch(`${host}${agentPath}${accountPath}`, {
      method: request.method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(cfg.agent.timeout_ms),
    });
    if (!response.ok) {
      let detail = agentErrors[response.status] ?? "The agent could not process the service account request.";
      if (response.status === 422 || response.status === 503) {
        const error = await response.json().catch(() => null) as { detail?: unknown } | null;
        if (typeof error?.detail === "string") {
          detail = agentCredentialErrors.get(`${response.status}:${error.detail}`) ?? detail;
        }
      } else {
        await response.body?.cancel();
      }
      return reply.code(response.status).send({ detail });
    }
    if (request.method === "GET") {
      const accounts = await response.json();
      if (!Array.isArray(accounts)) {
        return reply.code(502).send({ detail: "The agent returned an invalid service account list." });
      }
      return accounts.flatMap(account =>
        typeof account?.sa_name === "string" && validName.test(account.sa_name) ? [{ sa_name: account.sa_name }] : []);
    }
    await response.body?.cancel();
    return reply.code(response.status).send({ sa_name: name ?? body?.sa_name });
  } catch {
    return reply.code(502).send({ detail: "Unable to reach the agent's service account API." });
  }
}

async function writeCredentials(request: FastifyRequest<{ Body: Credentials }>, reply: FastifyReply, account?: string) {
  const { username, password } = request.body ?? {};
  const login = account ?? (typeof username === "string" ? username.trim() : "");
  if (!login || typeof password !== "string" || !password) {
    const detail = account ? "Enter a new service account password." : "Enter a service account username and password.";
    return reply.code(400).send({ detail });
  }
  if (!validName.test(login)) {
    const detail = account ? "Enter a valid service account name." : "The username must start with a lowercase letter or digit and use up to 63 lowercase letters, digits, dots, underscores, or hyphens.";
    return reply.code(400).send({ detail });
  }
  const configuredKey = process.env.SA_CREDENTIAL_ENCRYPTION_KEY?.trim() ?? "";
  if (!/^[\w-]{43}=$/.test(configuredKey)) {
    return reply.code(503).send({ detail: "Service account encryption is unavailable. Configure the UI server's SA_CREDENTIAL_ENCRYPTION_KEY." });
  }
  const ciphertext = encryptCredentials(Buffer.from(configuredKey, "base64url"), login, password);
  const body = account ? { ciphertext } : { sa_name: login, ciphertext };
  return forward(request, reply, account, body);
}

export async function serviceAccountRoutes(fastify: FastifyInstance) {
  fastify.addHook("preHandler", async (request, reply) => {
    if (!getSettings().features.temporal_support_enabled) {
      return reply.code(404).send({ detail: "Service accounts are unavailable." });
    }
    if (!PRIVILEGED_ROLES.has(request.session?.role ?? "")) {
      return reply.code(403).send({ detail: "Developer access is required to manage service accounts." });
    }
    reply.header("Cache-Control", "no-store");
  });

  fastify.get("/schedules/service-accounts", (request, reply) => forward(request, reply));
  fastify.post<{ Body: Credentials }>("/schedules/service-accounts", (request, reply) => writeCredentials(request, reply));
  fastify.put<{ Params: AccountParams; Body: Credentials }>("/schedules/service-accounts/:name", (request, reply) =>
    writeCredentials(request, reply, request.params.name));
  fastify.delete<{ Params: AccountParams }>("/schedules/service-accounts/:name", (request, reply) => {
    if (!validName.test(request.params.name)) {
      return reply.code(400).send({ detail: "Enter a valid service account name." });
    }
    return forward(request, reply, request.params.name);
  });
}
