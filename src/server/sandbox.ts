/** A separate, stateless origin serving only the two MCP Apps proxy assets. */
import Fastify from "fastify";
import { readFile } from "node:fs/promises";
import { pathToFileURL, URL as NodeURL } from "node:url";
import { appOrigin, buildSandboxCspHeader, parseCspQueryParam, SANDBOX_JS_CSP } from "./utils/mcp-apps-csp.js";

export async function sandboxServer(host: string) {
  const origin = appOrigin(host);
  if (!origin) throw new Error("Set MCP_APPS_HOST_ORIGIN to the trusted chat origin");
  const server = Fastify({ logger: false });
  const [html, js] = await Promise.all(["html", "js"].map(ext =>
    readFile(new NodeURL(`./static/sandbox_proxy.${ext}`, import.meta.url), "utf8")));
  server.get("/sandbox_proxy.js", async (_, reply) => reply
    .header("Content-Security-Policy", SANDBOX_JS_CSP)
    .header("X-Content-Type-Options", "nosniff").type("text/javascript").send(js));
  server.get<{Querystring: {hostOrigin?: string; csp?: string}}>("/sandbox_proxy.html", async (req, reply) => {
    if (req.query.hostOrigin !== origin) return reply.code(403).send();
    return reply.header("Cache-Control", "no-store")
      .header("Content-Security-Policy", buildSandboxCspHeader(parseCspQueryParam(req.query.csp), origin))
      .header("X-Content-Type-Options", "nosniff")
      .header("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=()")
      .type("text/html; charset=utf-8").send(html);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = await sandboxServer(process.env.MCP_APPS_HOST_ORIGIN ?? "");
  await server.listen({ host: process.env.SANDBOX_BIND_HOST || "127.0.0.1", port: Number(process.env.SANDBOX_PORT || 18081) });
}
