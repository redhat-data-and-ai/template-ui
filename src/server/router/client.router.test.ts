import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';

// The real auth-check plugin rewrites the session; inject it directly instead.
vi.mock('../plugins/auth-check.plugin.js', async () => {
  const fp = (await import('fastify-plugin')).default;
  return { default: fp(async () => {}) };
});

// Each test gets a deep copy of the settings: mutating the cached object
// would write through to the module's shared DEFAULTS.
const settingsState = vi.hoisted(() => ({ current: undefined as any }));
vi.mock('../utils/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/settings.js')>();
  return { ...actual, getSettings: () => settingsState.current ?? actual.getSettings() };
});

import { getSettings, resetSettings } from '../utils/settings.js';

const AGENT = 'http://agent.test';
let session: Record<string, any>;
let app: FastifyInstance | undefined;
const realReadFile = fsp.readFile;

async function buildApp(): Promise<FastifyInstance> {
  const { clientRoutes } = await import('./client.router.js');
  const instance = Fastify({ logger: false });
  instance.decorateRequest('session', null as any);
  instance.addHook('onRequest', async (req) => {
    (req as any).session = session;
  });
  await instance.register(clientRoutes);
  await instance.ready();
  return instance;
}

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  const mock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => handler(String(input), init));
  vi.stubGlobal('fetch', mock);
  return mock;
}

function decodeAttr(html: string, attr: string): any {
  const match = new RegExp(`${attr}="([^"]*)"`).exec(html);
  return JSON.parse(decodeURIComponent(match![1]));
}

beforeEach(() => {
  session = {};
  delete process.env.AGENT_HOST;
  settingsState.current = undefined;
  resetSettings();
  settingsState.current = structuredClone(getSettings());
  getSettings().agent.endpoint = AGENT;
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.BASE_PATH;
  (fsp as any).readFile = realReadFile;
  syncBuiltinESMExports();
  resetSettings();
});

describe('GET /_health', () => {
  it('answers OK', async () => {
    app = await buildApp();
    const res = await app.inject({ method: 'GET', url: '/_health' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('OK');
  });
});

describe('GET /* (SPA shell)', () => {
  it('renders the shell with an HTML-escaped agent name and session user data', async () => {
    stubFetch((url) =>
      url.endsWith("/info") ? Response.json({ name: `<Bob's "A&B">` }) : new Response('', { status: 404 }),
    );
    session = {
      user: { preferred_username: 'alice', email: 'alice@example.com', sub: 's1' },
      token: { access_token: 'sess-token', expires_at: Date.now() + 60_000 },
      role: 'users',
    };
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/chat/123' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toContain('<title>&lt;Bob&#39;s &quot;A&amp;B&quot;&gt;</title>');
    expect(res.body).toContain('href="/dist/frontend/template-ui.css"');
    expect(res.body).toMatch(/src="\/dist\/frontend\/main\.umd\.js\?v=[a-z0-9]+"/);

    const user = decodeAttr(res.body, 'data-user');
    expect(user).toMatchObject({ preferred_username: 'alice', accessToken: 'sess-token' });
    const appData = decodeAttr(res.body, 'data-app');
    expect(appData).toMatchObject({
      apiUrl: '',
      basePath: '/',
      refreshableToken: '',
      agentName: `<Bob's "A&B">`,
      userRole: 'users',
    });
    expect(appData.features).toEqual(getSettings().features);
  });

  it.each([
    ['x-auth-access-token', { 'x-auth-access-token': 'gw-token' }, 'gw-token'],
    ['x-token', { 'x-token': 'x-tok' }, 'x-tok'],
    ['no header', {}, ''],
  ])('falls back to the %s header when the session has no token', async (_l, headers, expected) => {
    stubFetch(() => new Response('', { status: 500 }));
    session = { user: { preferred_username: 'bob' } };
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/', headers });

    expect(decodeAttr(res.body, 'data-user').accessToken).toBe(expected);
    const appData = decodeAttr(res.body, 'data-app');
    expect(appData.agentName).toBe('Agent');
    expect(appData.userRole).toBeNull();
  });

  it('prefixes asset and API URLs with BASE_PATH (trailing slashes stripped)', async () => {
    stubFetch(() => Response.json({}));
    process.env.BASE_PATH = '/ui///';
    vi.resetModules();
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/' });

    expect(res.body).toContain('href="/ui/dist/frontend/template-ui.css"');
    expect(res.body).toContain('src="/ui/dist/frontend/main.umd.js?v=');
    expect(decodeAttr(res.body, 'data-app')).toMatchObject({ apiUrl: '/ui/api/proxy/agent', basePath: '/ui' });
  });
});

describe('GET /auth/login', () => {
  it.each([
    ['/auth/login?redirect=/chat/9', '/chat/9'],
    ['/auth/login', '/'],
    ['/auth/login?redirect=/a&redirect=/b', '/'],
  ])('%s stores redirectUri=%s and redirects to /login', async (url, expected) => {
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url });

    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/login');
    expect(session.redirectUri).toBe(expected);
  });
});

describe('GET /mcp/oauth/callback', () => {
  it('forwards the query string and cookie, mirroring status and content type', async () => {
    const mock = stubFetch(() => new Response('{"ok":true}', { status: 201, headers: { 'content-type': 'application/json' } }));
    app = await buildApp();

    const res = await app.inject({
      method: 'GET',
      url: '/mcp/oauth/callback?code=abc&state=xyz',
      headers: { cookie: 'sid=1' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.body).toBe('{"ok":true}');
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe(`${AGENT}/mcp/oauth/callback?code=abc&state=xyz`);
    expect(init).toEqual({ headers: { cookie: 'sid=1' } });
  });

  it('falls back to the default local agent host when nothing is configured', async () => {
    const mock = stubFetch(() => new Response('ok', { status: 200, headers: { 'content-type': 'text/plain' } }));
    getSettings().agent.endpoint = '';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/mcp/oauth/callback?state=s' });

    expect(res.statusCode).toBe(200);
    expect(mock.mock.calls[0][0]).toBe('http://localhost:5002/mcp/oauth/callback?state=s');
  });

  it('omits the query string, sends an empty cookie and defaults to text/html', async () => {
    const mock = stubFetch(() => {
      const resp = new Response('<p>done</p>', { status: 200 });
      resp.headers.delete('content-type');
      return resp;
    });
    process.env.AGENT_HOST = 'http://env-agent';
    getSettings().agent.endpoint = '';
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/mcp/oauth/callback' });

    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toBe('<p>done</p>');
    expect(mock.mock.calls[0][0]).toBe('http://env-agent/mcp/oauth/callback');
    expect(mock.mock.calls[0][1]).toEqual({ headers: { cookie: '' } });
  });
});

describe('MCP Apps sandbox assets', () => {
  it('returns 500 when the sandbox asset cannot be found in any location', async () => {
    getSettings().features.mcp_apps_enabled = true;
    const attempted: string[] = [];
    (fsp as any).readFile = vi.fn(async (p: string) => {
      attempted.push(String(p));
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    });
    syncBuiltinESMExports();
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/sandbox_proxy.js' });

    expect(res.statusCode).toBe(500);
    expect(res.json().message).toBe('MCP Apps sandbox asset not found: sandbox_proxy.js');
    expect(attempted).toHaveLength(3);
    expect(attempted.every((p) => p.endsWith('sandbox_proxy.js'))).toBe(true);
    // The onSend hook still applies the JS CSP even on the error response.
    expect(res.headers['content-security-policy']).toBeDefined();
  });

  it('serves sandbox_proxy.html with SAMEORIGIN framing when enabled', async () => {
    getSettings().features.mcp_apps_enabled = true;
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/sandbox_proxy.html?x=1' });

    expect(res.statusCode).toBe(200);
    expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  it.each(['/sandbox_proxy.html', '/sandbox_proxy.js'])('%s is 404 when MCP Apps are disabled', async (url) => {
    getSettings().features.mcp_apps_enabled = false;
    app = await buildApp();

    const res = await app.inject({ method: 'GET', url });

    expect(res.statusCode).toBe(404);
    expect(res.body).toBe('MCP Apps sandbox is disabled');
  });
});
