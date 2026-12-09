import Fastify, { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  current: {} as any,
}));

vi.mock("../utils/settings.js", () => ({
  getSettings: () => settings.current,
}));

const engine = vi.hoisted(() => ({
  evaluate: vi.fn(),
  isLoaded: vi.fn(),
  reload: vi.fn(),
  destroy: vi.fn(),
}));
const createOpaEngine = vi.hoisted(() => vi.fn());
vi.mock("../utils/opa.js", () => ({ createOpaEngine }));

import opaPlugin from "./opa.plugin.js";

function makeSettings(overrides: Record<string, unknown> = {}) {
  return {
    branding: { title: "T" },
    features: { debug_mode_default: true },
    agent: { endpoint: "http://agent" },
    security: { rate_limit: { max: 50 } },
    platform: {
      opa: {
        enabled: true,
        policy_path: "/policies",
        fail_on_violation: false,
        approved_auth_providers: ["oidc"],
        internal_endpoint_suffixes: [".svc"],
        max_session_ttl_days: 7,
        restrict_debug_mode: true,
        restricted_features: ["memory_enabled"],
        max_rate_limit: 200,
        ...overrides,
      },
    },
  };
}

function captureLogs(app: FastifyInstance) {
  const info = vi.spyOn(app.log, "info");
  const warn = vi.spyOn(app.log, "warn");
  const error = vi.spyOn(app.log, "error");
  return { info, warn, error };
}

describe("opa plugin", () => {
  let app: FastifyInstance;
  const savedProvider = process.env.SSO_AUTH_PROVIDER;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.SSO_AUTH_PROVIDER;
    settings.current = makeSettings();
    engine.evaluate.mockReturnValue([]);
    engine.isLoaded.mockReturnValue(true);
    createOpaEngine.mockResolvedValue(engine);
    app = Fastify({ logger: false });
  });

  afterEach(async () => {
    await app.close();
    if (savedProvider === undefined) delete process.env.SSO_AUTH_PROVIDER;
    else process.env.SSO_AUTH_PROVIDER = savedProvider;
  });

  it("creates the engine from the configured policy path and decorates fastify", async () => {
    await app.register(opaPlugin);
    await app.ready();

    expect(createOpaEngine).toHaveBeenCalledWith("/policies", expect.any(Object));
    expect(app.hasDecorator("opa")).toBe(true);
    expect(app.opa.engine).toBe(engine);
  });

  it("forwards engine log calls to the fastify logger", async () => {
    const logs = captureLogs(app);
    await app.register(opaPlugin);
    await app.ready();

    const logger = createOpaEngine.mock.calls[0][1];
    logger.info("i");
    logger.warn("w");
    logger.error("e");
    expect(logs.info).toHaveBeenCalledWith("i");
    expect(logs.warn).toHaveBeenCalledWith("w");
    expect(logs.error).toHaveBeenCalledWith("e");
  });

  it("evaluates the current settings as policy input, defaulting the auth provider to oidc", async () => {
    await app.register(opaPlugin);
    await app.ready();

    const cfg = settings.current;
    expect(engine.evaluate).toHaveBeenCalledWith({
      branding: cfg.branding,
      features: cfg.features,
      agent: cfg.agent,
      security: cfg.security,
      auth_provider: "oidc",
      platform: {
        opa: {
          approved_auth_providers: ["oidc"],
          internal_endpoint_suffixes: [".svc"],
          max_session_ttl_days: 7,
          restrict_debug_mode: true,
          restricted_features: ["memory_enabled"],
          max_rate_limit: 200,
        },
      },
    });
  });

  it("re-reads settings and SSO_AUTH_PROVIDER on every evaluate()", async () => {
    await app.register(opaPlugin);
    await app.ready();

    process.env.SSO_AUTH_PROVIDER = "saml";
    settings.current = makeSettings({ max_rate_limit: 10 });
    engine.evaluate.mockReturnValue([{ message: "too high" }]);

    expect(app.opa.evaluate()).toEqual([{ message: "too high" }]);
    const input = engine.evaluate.mock.calls.at(-1)![0];
    expect(input.auth_provider).toBe("saml");
    expect(input.platform.opa.max_rate_limit).toBe(10);
  });

  it("logs a pass message when the loaded policy reports no violations", async () => {
    const logs = captureLogs(app);
    await app.register(opaPlugin);
    await app.ready();
    expect(logs.info).toHaveBeenCalledWith("OPA policy check passed — no violations");
  });

  it("stays quiet when no policy is loaded", async () => {
    engine.isLoaded.mockReturnValue(false);
    const logs = captureLogs(app);
    await app.register(opaPlugin);
    await app.ready();
    expect(logs.info).not.toHaveBeenCalledWith("OPA policy check passed — no violations");
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it("warns about each violation but still starts when fail_on_violation is false", async () => {
    engine.evaluate.mockReturnValue([{ message: "a" }, { message: "b" }]);
    const logs = captureLogs(app);
    await app.register(opaPlugin);
    await app.ready();

    expect(logs.warn).toHaveBeenCalledWith("OPA policy violation: a");
    expect(logs.warn).toHaveBeenCalledWith("OPA policy violation: b");
    expect(app.hasDecorator("opa")).toBe(true);
  });

  it("refuses to start when fail_on_violation is true and there are violations", async () => {
    settings.current = makeSettings({ fail_on_violation: true });
    engine.evaluate.mockReturnValue([{ message: "a" }, { message: "b" }]);
    const start = async () => {
      await app.register(opaPlugin);
      await app.ready();
    };

    await expect(start()).rejects.toThrow(
      "OPA policy check failed with 2 violation(s) — set platform.opa.fail_on_violation=false to allow startup",
    );
  });

  it("destroys the engine when fastify closes", async () => {
    await app.register(opaPlugin);
    await app.ready();
    expect(engine.destroy).not.toHaveBeenCalled();
    await app.close();
    expect(engine.destroy).toHaveBeenCalledTimes(1);
  });
});
