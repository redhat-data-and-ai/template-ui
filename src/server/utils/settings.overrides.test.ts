import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { getSettings, resetSettings, getAgentName } from "./settings.js";

// Env overrides mutate whatever nested objects the merged config holds. For any section
// the YAML file omits, those objects are the module DEFAULTS themselves (deepMerge only
// copies the levels present in the file), so an override would leak into later tests.
// Every section that an override touches is therefore mentioned here to force copies.
const VALID_BASE = `
branding:
  title: "Base Agent"
  colors:
    light: { primary: "#0066cc", accent: "#a60000", background: "#ffffff", foreground: "#1a1a1a" }
    dark: { primary: "#4dabf7", accent: "#f56e6e", background: "#0a1628", foreground: "#f0f4f8" }
features: { auth_enabled: true }
agent: { timeout_ms: 30000 }
auth: { enabled: true }
security:
  helmet: { csp: { default_src: ["'self'"] } }
  rate_limit: { max: 100 }
  session: { max_age_days: 30 }
platform: { opa: { enabled: false } }
server: { port: 8080 }
logging: { level: "info" }
`;

describe("settings — env overrides, validation and agent name", () => {
  let originalEnv: NodeJS.ProcessEnv;
  let dir: string;

  function useConfig(yamlText: string): void {
    const file = join(dir, `settings-${Math.random().toString(36).slice(2)}.yaml`);
    writeFileSync(file, yamlText);
    process.env.UI_CONFIG_PATH = file;
  }

  beforeEach(() => {
    originalEnv = { ...process.env };
    // Start every test from a known env so ambient values don't leak in
    for (const key of Object.keys(process.env)) {
      if (
        /^(BRANDING_|FEATURE_|MCP_DCR_|AGENT_|SSO_|SESSION_|SECURITY_|PLATFORM_OPA_|CSP_|RATE_LIMIT_)/.test(key) ||
        ["AUTH_ENABLED", "PORT", "LOG_LEVEL", "ENVIRONMENT", "AGENT_HOST", "UI_CONFIG_PATH"].includes(key)
      ) {
        delete process.env[key];
      }
    }
    dir = mkdtempSync(join(tmpdir(), "settings-test-"));
    resetSettings();
  });

  afterEach(() => {
    process.env = originalEnv;
    rmSync(dir, { recursive: true, force: true });
    resetSettings();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe("caching", () => {
    it("returns the same cached object until resetSettings() is called", () => {
      useConfig(VALID_BASE);
      const first = getSettings();
      expect(getSettings()).toBe(first);
      resetSettings();
      expect(getSettings()).not.toBe(first);
    });
  });

  describe("YAML loading", () => {
    it("rethrows read errors other than ENOENT/ENOTDIR (e.g. path is a directory)", () => {
      const sub = join(dir, "a-directory");
      mkdirSync(sub);
      process.env.UI_CONFIG_PATH = sub;
      expect(() => getSettings()).toThrow(/EISDIR/);
    });

    it("ignores prototype-polluting keys during merge", () => {
      useConfig(`
branding:
  title: "Safe"
constructor:
  polluted: true
`);
      const cfg = getSettings() as unknown as Record<string, unknown>;
      expect((cfg.branding as { title: string }).title).toBe("Safe");
      expect(Object.prototype.hasOwnProperty.call(cfg, "constructor")).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it("backfills frame_src defaults when the file sets an empty list", () => {
      useConfig(`
security:
  helmet:
    csp:
      frame_src: []
`);
      expect(getSettings().security.helmet.csp.frame_src).toEqual(["'self'"]);
    });

    it("restores default color objects when the file nulls them out", () => {
      useConfig(`
branding:
  title: "No Colors"
  colors:
    light: null
    dark: null
`);
      const cfg = getSettings();
      expect(cfg.branding.colors.light.primary).toBe("#0066cc");
      expect(cfg.branding.colors.dark.primary).toBe("#4dabf7");
    });

    it("restores the whole colors block when the file nulls it", () => {
      useConfig(`
branding:
  title: "No Colors"
  colors: null
`);
      const cfg = getSettings();
      expect(cfg.branding.colors.light.background).toBe("#ffffff");
      expect(cfg.branding.colors.dark.background).toBe("#0a1628");
    });
  });

  describe("validation errors", () => {
    const cases: Array<[string, string, RegExp]> = [
      ["empty title", `branding:\n  title: "   "\n`, /branding.title is required/],
      ["non-boolean debug_mode_default", `features:\n  debug_mode_default: "on"\n`, /features.debug_mode_default must be boolean/],
      ["non-boolean auth_enabled", `features:\n  auth_enabled: "yes"\n`, /features.auth_enabled must be boolean/],
      ["non-boolean mcp_apps_enabled", `features:\n  mcp_apps_enabled: 1\n`, /features.mcp_apps_enabled must be boolean/],
      ["non-boolean streaming", `agent:\n  streaming: "no"\n`, /agent.streaming must be boolean/],
      [
        "invalid sso_issuer_host",
        `auth:\n  enabled: true\n  sso_issuer_host: "not a url"\n`,
        /auth.sso_issuer_host must be a valid URL/,
      ],
      [
        "invalid sso_callback_url",
        `auth:\n  enabled: true\n  sso_callback_url: "nope"\n`,
        /auth.sso_callback_url must be a valid URL/,
      ],
      ["zero rate limit max", `security:\n  rate_limit:\n    max: 0\n`, /security.rate_limit.max must be a positive number/],
      ["blank rate limit window", `security:\n  rate_limit:\n    window: " "\n`, /security.rate_limit.window is required/],
      ["zero session max age", `security:\n  session:\n    max_age_days: 0\n`, /security.session.max_age_days must be a positive number/],
      ["port out of range", `server:\n  port: 70000\n`, /server.port must be between 1 and 65535/],
      ["quick_prompts not a list", `quick_prompts: "hello"\n`, /quick_prompts must be a list of strings/],
    ];

    it.each(cases)("rejects %s", (_name, body, expected) => {
      useConfig(body);
      expect(() => getSettings()).toThrow(expected);
    });

    it("accepts valid SSO URLs when auth is enabled", () => {
      useConfig(`
auth:
  enabled: true
  sso_issuer_host: "https://sso.example.com"
  sso_callback_url: "https://app.example.com/callback"
`);
      const cfg = getSettings();
      expect(cfg.auth.sso_issuer_host).toBe("https://sso.example.com");
      expect(cfg.auth.sso_callback_url).toBe("https://app.example.com/callback");
    });

    it("skips SSO URL validation when auth is disabled", () => {
      useConfig(`
auth:
  enabled: false
  sso_issuer_host: "not a url"
`);
      expect(getSettings().auth.sso_issuer_host).toBe("not a url");
    });

    it("skips rate limit validation when rate limiting is disabled", () => {
      useConfig(`
security:
  rate_limit:
    enabled: false
    max: 0
    window: ""
`);
      expect(getSettings().security.rate_limit.max).toBe(0);
    });
  });

  describe("env overrides", () => {
    it("applies branding URL and dark/light color overrides", () => {
      useConfig(VALID_BASE);
      Object.assign(process.env, {
        BRANDING_LOGO_URL: "/logo.svg",
        BRANDING_FAVICON_URL: "/fav.ico",
        BRANDING_ACCENT_LIGHT: "#111111",
        BRANDING_BG_LIGHT: "#222222",
        BRANDING_FG_LIGHT: "#333333",
        BRANDING_PRIMARY_DARK: "#444444",
        BRANDING_ACCENT_DARK: "#555555",
        BRANDING_BG_DARK: "#666666",
        BRANDING_FG_DARK: "#777777",
      });
      const { branding } = getSettings();
      expect(branding.logo_url).toBe("/logo.svg");
      expect(branding.favicon_url).toBe("/fav.ico");
      expect(branding.colors.light).toMatchObject({
        accent: "#111111",
        background: "#222222",
        foreground: "#333333",
      });
      expect(branding.colors.dark).toEqual({
        primary: "#444444",
        accent: "#555555",
        background: "#666666",
        foreground: "#777777",
      });
    });

    it("rejects an invalid color supplied via env", () => {
      useConfig(VALID_BASE);
      process.env.BRANDING_FG_DARK = "black";
      expect(() => getSettings()).toThrow(/branding.colors.dark.foreground must be a valid hex color \(got 'black'\)/);
    });

    it("applies feature flag overrides", () => {
      useConfig(VALID_BASE);
      process.env.MCP_DCR_ENABLED = "false";
      process.env.FEATURE_MCP_APPS_ENABLED = "false";
      const { features } = getSettings();
      expect(features.mcp_dcr_enabled).toBe(false);
      expect(features.mcp_apps_enabled).toBe(false);
    });

    it("ignores a non-numeric AGENT_TIMEOUT_MS", () => {
      useConfig(VALID_BASE);
      process.env.AGENT_TIMEOUT_MS = "soon";
      expect(getSettings().agent.timeout_ms).toBe(30000);
    });

    it("applies SSO overrides from env", () => {
      useConfig(VALID_BASE);
      Object.assign(process.env, {
        SSO_CLIENT_ID: "client",
        SSO_CLIENT_SECRET: "shh",
        SSO_ISSUER_HOST: "https://issuer.example.com",
        SSO_CALLBACK_URL: "https://app.example.com/cb",
      });
      expect(getSettings().auth).toMatchObject({
        sso_client_id: "client",
        sso_client_secret: "shh",
        sso_issuer_host: "https://issuer.example.com",
        sso_callback_url: "https://app.example.com/cb",
      });
    });

    it("applies session overrides, with SECURITY_SESSION_SECURE_COOKIE winning", () => {
      useConfig(VALID_BASE);
      Object.assign(process.env, {
        SESSION_SECURE_COOKIE: "false",
        SECURITY_SESSION_SECURE_COOKIE: "true",
        SESSION_HTTP_ONLY: "false",
        SESSION_SAME_SITE: "STRICT",
        SECURITY_SESSION_MAX_AGE_DAYS: "7",
      });
      const { session } = getSettings().security;
      expect(session).toEqual({
        secure_cookie: true,
        http_only: false,
        same_site: "strict",
        max_age_days: 7,
      });
    });

    it("ignores an unknown SESSION_SAME_SITE value and a non-numeric max age", () => {
      useConfig(VALID_BASE);
      process.env.SESSION_SAME_SITE = "sideways";
      process.env.SECURITY_SESSION_MAX_AGE_DAYS = "forever";
      const { session } = getSettings().security;
      expect(session.same_site).toBe("lax");
      expect(session.max_age_days).toBe(30);
    });

    it("applies platform OPA overrides", () => {
      useConfig(VALID_BASE);
      process.env.PLATFORM_OPA_ENABLED = "true";
      process.env.PLATFORM_OPA_POLICY_PATH = "/policies";
      process.env.PLATFORM_OPA_FAIL_ON_VIOLATION = "true";
      expect(getSettings().platform.opa).toMatchObject({
        enabled: true,
        policy_path: "/policies",
        fail_on_violation: true,
      });
    });

    it("splits CSP overrides on spaces", () => {
      useConfig(VALID_BASE);
      process.env.CSP_SCRIPT_SRC = "'self' https://cdn.example.com";
      process.env.CSP_CONNECT_SRC = "'self' wss://ws.example.com";
      process.env.CSP_FRAME_SRC = "'self' https://frames.example.com";
      const { csp } = getSettings().security.helmet;
      expect(csp.script_src).toEqual(["'self'", "https://cdn.example.com"]);
      expect(csp.connect_src).toEqual(["'self'", "wss://ws.example.com"]);
      expect(csp.frame_src).toEqual(["'self'", "https://frames.example.com"]);
    });

    it("applies rate limit overrides, with SECURITY_RATE_LIMIT_MAX winning", () => {
      useConfig(VALID_BASE);
      process.env.RATE_LIMIT_MAX = "10";
      process.env.SECURITY_RATE_LIMIT_MAX = "20";
      process.env.SECURITY_RATE_LIMIT_WINDOW = "5 minutes";
      const { rate_limit } = getSettings().security;
      expect(rate_limit.max).toBe(20);
      expect(rate_limit.window).toBe("5 minutes");
    });

    it("uses RATE_LIMIT_MAX alone and ignores non-numeric rate limits", () => {
      useConfig(VALID_BASE);
      process.env.RATE_LIMIT_MAX = "15";
      process.env.SECURITY_RATE_LIMIT_MAX = "lots";
      expect(getSettings().security.rate_limit.max).toBe(15);

      resetSettings();
      process.env.RATE_LIMIT_MAX = "many";
      delete process.env.SECURITY_RATE_LIMIT_MAX;
      expect(getSettings().security.rate_limit.max).toBe(100);
    });

    it("applies PORT and LOG_LEVEL overrides and ignores a non-numeric PORT", () => {
      useConfig(VALID_BASE);
      process.env.PORT = "9090";
      process.env.LOG_LEVEL = "debug";
      expect(getSettings().server.port).toBe(9090);
      expect(getSettings().logging.level).toBe("debug");

      resetSettings();
      process.env.PORT = "http";
      expect(getSettings().server.port).toBe(8080);
    });
  });

  describe("production cookie warning", () => {
    it("warns when production runs without secure cookies", () => {
      useConfig(VALID_BASE);
      process.env.ENVIRONMENT = "production";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      getSettings();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("secure_cookie=false"));
    });

    it("does not warn in production when secure cookies are on", () => {
      useConfig(VALID_BASE);
      process.env.ENVIRONMENT = "production";
      process.env.SESSION_SECURE_COOKIE = "true";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      getSettings();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe("getAgentName", () => {
    it("fetches /info from the configured endpoint and caches the name", async () => {
      useConfig(`
agent:
  endpoint: "http://agent.internal:9000"
`);
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ name: "Helper" }) });
      vi.stubGlobal("fetch", fetchMock);

      expect(await getAgentName()).toBe("Helper");
      expect(await getAgentName()).toBe("Helper");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe("http://agent.internal:9000/info");
    });

    it("falls back to AGENT_HOST and to 'Agent' when the response has no name", async () => {
      useConfig(VALID_BASE);
      process.env.AGENT_HOST = "http://host-from-env:1234";
      const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
      vi.stubGlobal("fetch", fetchMock);

      expect(await getAgentName()).toBe("Agent");
      expect(fetchMock.mock.calls[0][0]).toBe("http://host-from-env:1234/info");
    });

    it("uses localhost:5002 by default and returns 'Agent' on a non-OK response", async () => {
      useConfig(VALID_BASE);
      const fetchMock = vi.fn().mockResolvedValue({ ok: false, json: async () => ({ name: "ignored" }) });
      vi.stubGlobal("fetch", fetchMock);

      expect(await getAgentName()).toBe("Agent");
      expect(fetchMock.mock.calls[0][0]).toBe("http://localhost:5002/info");
    });

    it("returns 'Agent' when the agent is unreachable", async () => {
      useConfig(VALID_BASE);
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
      expect(await getAgentName()).toBe("Agent");
    });
  });
});
