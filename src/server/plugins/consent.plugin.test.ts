import Fastify, { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockSettings = { agent: { endpoint: '' as string } };

vi.mock('../utils/settings.js', () => ({
  getSettings: () => mockSettings,
}));

import { consentPlugin } from './consent.plugin.js';

type FakeSession = Record<string, any> | undefined;

const HOST = 'app.example.com';
const ORIGIN = `http://${HOST}`;

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

async function buildApp(session: FakeSession): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('session', null as any);
  app.addHook('onRequest', async (request) => {
    (request as any).session = session;
  });
  await app.register(consentPlugin);
  await app.ready();
  return app;
}

describe('consentPlugin', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    mockSettings.agent.endpoint = 'http://agent.test';
    delete process.env.AUTH_ENABLED;
    delete process.env.AGENT_HOST;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllGlobals();
    delete process.env.AUTH_ENABLED;
    delete process.env.AGENT_HOST;
  });

  describe('CSRF origin verification', () => {
    const user = { preferred_username: 'jdoe', sub: 'sub-1' };

    it('rejects POST without Origin header with 403 missing_origin', async () => {
      app = await buildApp({ user });
      const res = await app.inject({ method: 'POST', url: '/auth/consent/approve', headers: { host: HOST } });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: 'missing_origin', message: 'Origin header is required' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a cross-origin request with 403 cross_origin_denied', async () => {
      app = await buildApp({ user });
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: 'http://evil.example.com' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('cross_origin_denied');
    });

    it('rejects a malformed Origin header with 403 invalid_origin', async () => {
      app = await buildApp({ user });
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/revoke',
        headers: { host: HOST, origin: 'not a url' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('invalid_origin');
    });

    it('honours x-forwarded-proto=https when computing the allowed origin', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { granted_at: '2026-01-01T00:00:00Z' }));
      app = await buildApp({ user });

      const ok = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: `https://${HOST}`, 'x-forwarded-proto': 'https, http' },
      });
      expect(ok.statusCode).toBe(200);

      const denied = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: `http://${HOST}`, 'x-forwarded-proto': 'https' },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error).toBe('cross_origin_denied');
    });

    it('ignores an unrecognised x-forwarded-proto and falls back to the request protocol', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, {}));
      app = await buildApp({ user });
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: ORIGIN, 'x-forwarded-proto': 'gopher' },
      });
      expect(res.statusCode).toBe(200);
    });

    it('skips the origin check when AUTH_ENABLED=false', async () => {
      process.env.AUTH_ENABLED = 'false';
      fetchMock.mockResolvedValue(jsonResponse(200, { granted_at: 'x' }));
      app = await buildApp({ user });
      const res = await app.inject({ method: 'POST', url: '/auth/consent/approve', headers: { host: HOST } });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('POST /auth/consent/approve', () => {
    it('returns 401 when there is no session user', async () => {
      app = await buildApp({});
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ error: 'Not authenticated' });
    });

    it('returns 401 when the session is missing entirely', async () => {
      app = await buildApp(undefined);
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(401);
    });

    it('stores consent on the agent and in the session, then redirects to the saved URL', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { granted_at: '2026-02-03T04:05:06Z' }));
      const session: Record<string, any> = {
        user: { preferred_username: 'jdoe', sub: 'sub-1' },
        token: { access_token: 'tok-123' },
        postConsentRedirect: '/chat/42',
      };
      app = await buildApp(session);

      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: ORIGIN },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ message: 'Consent approved', redirectUrl: '/chat/42' });
      expect(session.consentApproved).toBe(true);
      expect(session.consentGrantedAt).toBe('2026-02-03T04:05:06Z');
      expect(session).not.toHaveProperty('postConsentRedirect');

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent.test/personalization/consent');
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-123',
        'X-User-ID': 'jdoe',
      });
    });

    it('omits Authorization, uses sub as X-User-ID, and defaults redirect to /', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { granted_at: 'g' }));
      const session: Record<string, any> = { user: { sub: 'sub-only' } };
      app = await buildApp(session);

      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: ORIGIN },
      });

      expect(res.json().redirectUrl).toBe('/');
      const headers = fetchMock.mock.calls[0][1].headers;
      expect(headers).not.toHaveProperty('Authorization');
      expect(headers['X-User-ID']).toBe('sub-only');
    });

    it('sends an empty X-User-ID when the user has neither username nor sub', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, {}));
      app = await buildApp({ user: { email: 'a@b.c' } });
      await app.inject({ method: 'POST', url: '/auth/consent/approve', headers: { host: HOST, origin: ORIGIN } });
      expect(fetchMock.mock.calls[0][1].headers['X-User-ID']).toBe('');
    });

    it('falls back to a session-only consent when the agent returns non-2xx', async () => {
      fetchMock.mockResolvedValue(jsonResponse(500, {}));
      const session: Record<string, any> = { user: { preferred_username: 'jdoe' } };
      app = await buildApp(session);

      const before = Date.now();
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: ORIGIN },
      });

      expect(res.statusCode).toBe(200);
      expect(session.consentApproved).toBe(true);
      expect(Date.parse(session.consentGrantedAt)).toBeGreaterThanOrEqual(before - 1000);
    });

    it('falls back to a session-only consent when the agent is unreachable', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const session: Record<string, any> = { user: { preferred_username: 'jdoe' } };
      app = await buildApp(session);

      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/approve',
        headers: { host: HOST, origin: ORIGIN },
      });

      expect(res.statusCode).toBe(200);
      expect(session.consentApproved).toBe(true);
      expect(typeof session.consentGrantedAt).toBe('string');
    });

    it('uses AGENT_HOST when no endpoint is configured', async () => {
      mockSettings.agent.endpoint = '';
      process.env.AGENT_HOST = 'http://env-agent:9000';
      fetchMock.mockResolvedValue(jsonResponse(200, {}));
      app = await buildApp({ user: { sub: 's' } });
      await app.inject({ method: 'POST', url: '/auth/consent/approve', headers: { host: HOST, origin: ORIGIN } });
      expect(fetchMock.mock.calls[0][0]).toBe('http://env-agent:9000/personalization/consent');
    });

    it('defaults to localhost:5002 when neither endpoint nor AGENT_HOST is set', async () => {
      mockSettings.agent.endpoint = '';
      fetchMock.mockResolvedValue(jsonResponse(200, {}));
      app = await buildApp({ user: { sub: 's' } });
      await app.inject({ method: 'POST', url: '/auth/consent/approve', headers: { host: HOST, origin: ORIGIN } });
      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:5002/personalization/consent');
    });
  });

  describe('GET /auth/consent/status', () => {
    it('returns consent from the session without calling the agent', async () => {
      app = await buildApp({ consentApproved: true, consentGrantedAt: '2026-01-01', token: { access_token: 't' } });
      const res = await app.inject({ method: 'GET', url: '/auth/consent/status' });
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.json()).toEqual({ hasConsent: true, grantedAt: '2026-01-01' });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('returns grantedAt null when session consent has no timestamp', async () => {
      app = await buildApp({ consentApproved: true });
      const res = await app.inject({ method: 'GET', url: '/auth/consent/status' });
      expect(res.json()).toEqual({ hasConsent: true, grantedAt: null });
    });

    it('returns no consent when there is no session or token', async () => {
      app = await buildApp(undefined);
      const res = await app.inject({ method: 'GET', url: '/auth/consent/status' });
      expect(res.json()).toEqual({ hasConsent: false, grantedAt: null });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('looks up consent on the agent and caches it in the session', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: true, granted_at: '2026-05-05' }));
      const session: Record<string, any> = { token: { access_token: 'abc' } };
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/consent/status' });

      expect(res.json()).toEqual({ hasConsent: true, grantedAt: '2026-05-05' });
      expect(session.consentApproved).toBe(true);
      expect(session.consentGrantedAt).toBe('2026-05-05');
      expect(fetchMock.mock.calls[0][1].headers).toEqual({ Authorization: 'Bearer abc' });
    });

    it('returns no consent when the agent says has_consent=false', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: false, granted_at: null }));
      const session: Record<string, any> = { token: { access_token: 'abc' } };
      app = await buildApp(session);
      const res = await app.inject({ method: 'GET', url: '/auth/consent/status' });
      expect(res.json()).toEqual({ hasConsent: false, grantedAt: null });
      expect(session.consentApproved).toBeUndefined();
    });

    it('returns no consent when the agent responds non-2xx', async () => {
      fetchMock.mockResolvedValue(jsonResponse(503, {}));
      app = await buildApp({ token: { access_token: 'abc' } });
      const res = await app.inject({ method: 'GET', url: '/auth/consent/status' });
      expect(res.json()).toEqual({ hasConsent: false, grantedAt: null });
    });

    it('returns no consent when the agent is unreachable', async () => {
      fetchMock.mockRejectedValue(new Error('timeout'));
      app = await buildApp({ token: { access_token: 'abc' } });
      const res = await app.inject({ method: 'GET', url: '/auth/consent/status' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ hasConsent: false, grantedAt: null });
    });
  });

  describe('POST /auth/consent/revoke', () => {
    it('returns 401 when there is no session user', async () => {
      app = await buildApp({});
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/revoke',
        headers: { host: HOST, origin: ORIGIN },
      });
      expect(res.statusCode).toBe(401);
    });

    it('revokes on the agent and clears session consent', async () => {
      fetchMock.mockResolvedValue(jsonResponse(204, null));
      const session: Record<string, any> = {
        user: { preferred_username: 'jdoe' },
        token: { access_token: 'tok' },
        consentApproved: true,
        consentGrantedAt: '2026-01-01',
      };
      app = await buildApp(session);

      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/revoke',
        headers: { host: HOST, origin: ORIGIN },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ message: 'Consent revoked' });
      expect(session.consentApproved).toBe(false);
      expect(session).not.toHaveProperty('consentGrantedAt');
      const [, init] = fetchMock.mock.calls[0];
      expect(init.method).toBe('DELETE');
      expect(init.headers).toEqual({ Authorization: 'Bearer tok', 'X-User-ID': 'jdoe' });
    });

    it('omits Authorization and falls back to sub / empty X-User-ID', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, {}));
      app = await buildApp({ user: { sub: 'the-sub' } });
      await app.inject({ method: 'POST', url: '/auth/consent/revoke', headers: { host: HOST, origin: ORIGIN } });
      expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'X-User-ID': 'the-sub' });

      await app.close();
      fetchMock.mockClear();
      app = await buildApp({ user: {} });
      await app.inject({ method: 'POST', url: '/auth/consent/revoke', headers: { host: HOST, origin: ORIGIN } });
      expect(fetchMock.mock.calls[0][1].headers).toEqual({ 'X-User-ID': '' });
    });

    it('returns 502 and keeps session consent when the agent responds non-2xx', async () => {
      fetchMock.mockResolvedValue(jsonResponse(500, {}));
      const session: Record<string, any> = { user: { sub: 's' }, consentApproved: true, consentGrantedAt: 'g' };
      app = await buildApp(session);

      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/revoke',
        headers: { host: HOST, origin: ORIGIN },
      });

      expect(res.statusCode).toBe(502);
      expect(res.json()).toEqual({ error: 'revoke_failed', message: 'Failed to revoke consent on the agent' });
      expect(session.consentApproved).toBe(true);
      expect(session.consentGrantedAt).toBe('g');
    });

    it('returns 502 when the agent is unreachable', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const session: Record<string, any> = { user: { sub: 's' }, consentApproved: true };
      app = await buildApp(session);

      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/revoke',
        headers: { host: HOST, origin: ORIGIN },
      });

      expect(res.statusCode).toBe(502);
      expect(res.json().message).toBe('Agent unreachable during consent revocation');
      expect(session.consentApproved).toBe(true);
    });

    it('rejects cross-origin revoke without contacting the agent', async () => {
      app = await buildApp({ user: { sub: 's' } });
      const res = await app.inject({
        method: 'POST',
        url: '/auth/consent/revoke',
        headers: { host: HOST, origin: 'http://evil.example.com' },
      });
      expect(res.statusCode).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
