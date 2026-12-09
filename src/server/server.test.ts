import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';

const redisMocks = vi.hoisted(() => ({
  connectRedis: vi.fn(async () => null),
  buildSessionStore: vi.fn((): unknown => undefined),
}));
vi.mock('./utils/redis.js', () => redisMocks);

const watcher = vi.hoisted(() => ({
  onReload: undefined as undefined | ((s: any) => void),
  cleanup: vi.fn(),
}));
vi.mock('./utils/configWatcher.js', () => ({
  watchConfig: vi.fn((_path: string, cb: (s: any) => void) => {
    watcher.onReload = cb;
    return watcher.cleanup;
  }),
}));

const pluginSpies = vi.hoisted(() => ({ opa: vi.fn(), auth: vi.fn() }));
vi.mock('./plugins/opa.plugin.js', async () => {
  const fp = (await import('fastify-plugin')).default;
  return { default: fp(async () => { pluginSpies.opa(); }) };
});
vi.mock('./plugins/auth.plugin.js', async () => {
  const fp = (await import('fastify-plugin')).default;
  return { authPlugin: fp(async () => { pluginSpies.auth(); }) };
});

// Each test gets a deep copy of the settings: mutating the cached object
// would write through to the module's shared DEFAULTS.
const settingsState = vi.hoisted(() => ({ current: undefined as any }));
vi.mock('./utils/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./utils/settings.js')>();
  return { ...actual, getSettings: () => settingsState.current ?? actual.getSettings() };
});

import { setupServer, startConfigWatcher } from './server.js';
import { watchConfig } from './utils/configWatcher.js';
import { getSettings, resetSettings, type UISettings } from './utils/settings.js';

const savedEnv = { ...process.env };
let server: FastifyInstance | undefined;

function cfg(): UISettings {
  return getSettings();
}

beforeEach(() => {
  process.env.COOKIE_SIGN = 'test-secret-value-that-is-32chars!!';
  process.env.FEATURE_AUTH_ENABLED = 'false';
  process.env.AUTH_ENABLED = 'false';
  process.env.ENVIRONMENT = 'test';
  settingsState.current = undefined;
  resetSettings();
  settingsState.current = structuredClone(getSettings());
  redisMocks.buildSessionStore.mockReturnValue(undefined);
  pluginSpies.opa.mockClear();
  pluginSpies.auth.mockClear();
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
  resetSettings();
});

function connectSrc(csp: string): string[] {
  const directive = csp.split(';').map((d) => d.trim()).find((d) => d.startsWith('connect-src')) ?? '';
  return directive.split(/\s+/).slice(1);
}

describe('setupServer — CSP connect-src', () => {
  it('adds the agent endpoint origin once', async () => {
    cfg().agent.endpoint = 'https://agent.example.com:8443/api/v1';
    server = await setupServer();

    const res = await server.inject({ method: 'GET', url: '/api/health' });
    const sources = connectSrc(String(res.headers['content-security-policy']));

    expect(sources.filter((s) => s === 'https://agent.example.com:8443')).toHaveLength(1);
  });

  it('does not duplicate an origin already allowed', async () => {
    cfg().agent.endpoint = 'https://dup.example.com/x';
    cfg().security.helmet.csp.connect_src = ["'self'", 'https://dup.example.com'];
    server = await setupServer();

    const res = await server.inject({ method: 'GET', url: '/api/health' });

    expect(connectSrc(String(res.headers['content-security-policy']))).toEqual(["'self'", 'https://dup.example.com']);
  });

  it('ignores an invalid agent endpoint instead of failing startup', async () => {
    cfg().agent.endpoint = 'not a url';
    cfg().security.helmet.csp.connect_src = ["'self'"];
    server = await setupServer();

    const res = await server.inject({ method: 'GET', url: '/api/health' });

    expect(res.statusCode).toBe(200);
    expect(connectSrc(String(res.headers['content-security-policy']))).toEqual(["'self'"]);
  });

  it('falls back to safe defaults for unset frame-src and cookie attributes', async () => {
    const c = cfg();
    (c.security.helmet.csp as { frame_src?: string[] }).frame_src = undefined;
    (c.security.session as { http_only?: boolean }).http_only = undefined;
    (c.security.session as { same_site?: string }).same_site = undefined;
    server = await setupServer();

    const res = await server.inject({ method: 'GET', url: '/auth/login?redirect=/x' });
    const cookie = String(res.headers['set-cookie']);

    expect(String(res.headers['content-security-policy'])).toContain("frame-src 'self'");
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Lax');
  });

  it('sends no CSP header when helmet is disabled', async () => {
    cfg().security.helmet.enabled = false;
    server = await setupServer();

    const res = await server.inject({ method: 'GET', url: '/api/health' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toBeUndefined();
  });
});

describe('setupServer — plugins and stores', () => {
  it('uses the Redis session store when one is available', async () => {
    const sessions = new Map<string, unknown>();
    const store = {
      get: vi.fn((sid: string, cb: (e: null, s: unknown) => void) => cb(null, sessions.get(sid) ?? null)),
      set: vi.fn((sid: string, s: unknown, cb: () => void) => { sessions.set(sid, s); cb(); }),
      destroy: vi.fn((sid: string, cb: () => void) => { sessions.delete(sid); cb(); }),
    };
    redisMocks.buildSessionStore.mockReturnValue(store);
    server = await setupServer();

    // /auth/login writes redirectUri into the session, forcing a save.
    const res = await server.inject({ method: 'GET', url: '/auth/login?redirect=/after' });

    expect(res.statusCode).toBe(302);
    expect(redisMocks.connectRedis).toHaveBeenCalled();
    expect(store.set).toHaveBeenCalledTimes(1);
    expect(store.set.mock.calls[0][1]).toMatchObject({ redirectUri: '/after' });
  });

  it('registers the auth and OPA plugins only when enabled', async () => {
    server = await setupServer();
    expect(pluginSpies.auth).not.toHaveBeenCalled();
    expect(pluginSpies.opa).not.toHaveBeenCalled();
    await server.close();

    cfg().features.auth_enabled = true;
    cfg().platform.opa.enabled = true;
    server = await setupServer();

    expect(pluginSpies.auth).toHaveBeenCalledTimes(1);
    expect(pluginSpies.opa).toHaveBeenCalledTimes(1);
  });

  it('rate-limits normal paths but never the excluded ones', async () => {
    const rl = cfg().security.rate_limit;
    rl.enabled = true;
    rl.max = 2;
    rl.window = '1 minute';
    rl.exclude_paths = ['/api/health'];
    server = await setupServer();

    const statuses = async (url: string) => {
      const out: number[] = [];
      for (let i = 0; i < 4; i++) out.push((await server!.inject({ method: 'GET', url })).statusCode);
      return out;
    };

    expect(await statuses('/api/health?probe=1')).toEqual([200, 200, 200, 200]);
    expect((await statuses('/api/config/branding')).at(-1)).toBe(429);
  });

  it.each([
    ['missing', undefined],
    ['too short', 'short'],
  ])('refuses to start when COOKIE_SIGN is %s', async (_label, value) => {
    if (value === undefined) delete process.env.COOKIE_SIGN;
    else process.env.COOKIE_SIGN = value;

    await expect(setupServer()).rejects.toThrow(/COOKIE_SIGN env var is required/);
  });

  it('strips X-Powered-By and Server headers', async () => {
    server = await setupServer();
    server.get('/__hdr', async (_req, reply) => {
      reply.header('X-Powered-By', 'x').header('Server', 'y');
      return 'ok';
    });

    const res = await server.inject({ method: 'GET', url: '/__hdr' });

    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers.server).toBeUndefined();
  });
});

describe('setupServer — logger selection', () => {
  it.each([
    ['production', 'info'],
    ['test', 'silent'],
  ])('ENVIRONMENT=%s uses log level %s', async (env, level) => {
    process.env.ENVIRONMENT = env;
    cfg().logging.level = 'info';
    server = await setupServer();
    expect(server.log.level).toBe(level);
  });

  it('defaults to the production logger when ENVIRONMENT is unset', async () => {
    delete process.env.ENVIRONMENT;
    cfg().logging.level = 'warn';
    server = await setupServer();
    expect(server.log.level).toBe('warn');
  });

  it('falls back to the default logger for an unknown ENVIRONMENT', async () => {
    process.env.ENVIRONMENT = 'staging';
    server = await setupServer();
    expect(server.log.level).toBe('info');
  });

  it('uses the pretty transport in development', async () => {
    process.env.ENVIRONMENT = 'development';
    server = await setupServer();
    expect(server.log.level).toBe('info');
    const res = await server.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
  });
});

describe('startConfigWatcher', () => {
  function fakeServer() {
    return { log: { info: vi.fn(), warn: vi.fn() } } as unknown as FastifyInstance & {
      log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
    };
  }

  function clone(s: UISettings): UISettings {
    return structuredClone(s);
  }

  it('watches the given path and returns the watcher cleanup', () => {
    const srv = fakeServer();
    const cleanup = startConfigWatcher('/cfg/settings.yaml', srv);

    expect(watchConfig).toHaveBeenCalledWith('/cfg/settings.yaml', expect.any(Function));
    expect(cleanup).toBe(watcher.cleanup);
  });

  it('reports only the reload when nothing relevant changed', () => {
    const srv = fakeServer();
    startConfigWatcher('/cfg', srv);

    watcher.onReload!(clone(cfg()));

    expect(srv.log.info).toHaveBeenCalledTimes(1);
    expect(srv.log.info).toHaveBeenCalledWith('[ConfigWatcher] Settings reloaded');
    expect(srv.log.warn).not.toHaveBeenCalled();
  });

  it('warns about restart-only changes and lists auto-applied ones', () => {
    const srv = fakeServer();
    const before = cfg();
    startConfigWatcher('/cfg', srv);

    const next = clone(before);
    next.security.rate_limit.max = before.security.rate_limit.max + 1;
    next.security.session.secure_cookie = !before.security.session.secure_cookie;
    next.security.helmet.enabled = !before.security.helmet.enabled;
    next.agent.timeout_ms = before.agent.timeout_ms + 1;
    next.agent.endpoint = 'http://new-agent';
    next.branding = { ...before.branding, title: `${before.branding.title}!` };
    watcher.onReload!(next);

    expect(srv.log.warn).toHaveBeenCalledWith(
      {
        settings: [
          'rate_limit (requires server restart)',
          'session (requires server restart)',
          'helmet (requires server restart)',
        ],
      },
      expect.stringContaining('require server restart'),
    );
    expect(srv.log.info).toHaveBeenCalledWith(
      {
        settings: [
          `agent.timeout_ms: ${before.agent.timeout_ms} → ${next.agent.timeout_ms}`,
          `agent.endpoint: ${before.agent.endpoint} → http://new-agent`,
          'branding (colors, title, logo)',
        ],
      },
      expect.stringContaining('applied without restart'),
    );
  });

  it('compares each reload against the previous one, not the original settings', () => {
    const srv = fakeServer();
    const before = cfg();
    startConfigWatcher('/cfg', srv);

    const next = clone(before);
    next.security.rate_limit.enabled = !before.security.rate_limit.enabled;
    next.security.session.max_age_days = before.security.session.max_age_days + 1;
    watcher.onReload!(next);
    expect(srv.log.warn).toHaveBeenCalledTimes(1);

    srv.log.warn.mockClear();
    watcher.onReload!(clone(next));
    expect(srv.log.warn).not.toHaveBeenCalled();

    const windowChanged = clone(next);
    windowChanged.security.rate_limit.window = 'other';
    watcher.onReload!(windowChanged);
    expect(srv.log.warn).toHaveBeenCalledWith({ settings: ['rate_limit (requires server restart)'] }, expect.any(String));
  });
});
