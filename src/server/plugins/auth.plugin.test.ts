import Fastify, { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sso = vi.hoisted(() => ({
  registeredOptions: undefined as any,
  generateAuthorizationUri: vi.fn(),
  getNewAccessTokenUsingRefreshToken: vi.fn(),
  userinfo: vi.fn(),
  getAccessTokenFromAuthorizationCodeFlow: vi.fn(),
}));

vi.mock('@fastify/oauth2', () => {
  const plugin = async (fastify: any, opts: any) => {
    sso.registeredOptions = opts;
    fastify.decorate('redhatSSO', {
      generateAuthorizationUri: sso.generateAuthorizationUri,
      getNewAccessTokenUsingRefreshToken: sso.getNewAccessTokenUsingRefreshToken,
      userinfo: sso.userinfo,
      getAccessTokenFromAuthorizationCodeFlow: sso.getAccessTokenFromAuthorizationCodeFlow,
    });
  };
  // Like the real plugin (wrapped with fastify-plugin), expose the decorator to the parent scope.
  (plugin as any)[Symbol.for('skip-override')] = true;
  return { default: plugin };
});

const mockSettings = vi.hoisted(() => ({
  agent: { endpoint: 'http://agent.test' },
  auth: {
    sso_client_id: 'client-id',
    sso_client_secret: 'client-secret',
    sso_callback_url: 'http://app.test/auth/callback/oidc',
    sso_issuer_host: 'https://sso.example.com/realms/test',
  },
}));

vi.mock('../utils/settings.js', () => ({
  getSettings: () => mockSettings,
}));

import { authPlugin } from './auth.plugin.js';

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

async function buildApp(session: Record<string, any>): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('session', null as any);
  app.addHook('onRequest', async (request) => {
    (request as any).session = session;
  });
  await app.register(authPlugin);
  await app.ready();
  return app;
}

describe('authPlugin', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let app: FastifyInstance | undefined;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    sso.generateAuthorizationUri.mockReset();
    sso.getNewAccessTokenUsingRefreshToken.mockReset();
    sso.userinfo.mockReset();
    sso.getAccessTokenFromAuthorizationCodeFlow.mockReset();
    mockSettings.agent.endpoint = 'http://agent.test';
    delete process.env.AGENT_HOST;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete process.env.AGENT_HOST;
  });

  it('registers the OAuth2 client from settings', async () => {
    app = await buildApp({});
    expect(sso.registeredOptions).toMatchObject({
      name: 'redhatSSO',
      credentials: { client: { id: 'client-id', secret: 'client-secret' } },
      callbackUri: 'http://app.test/auth/callback/oidc',
      discovery: { issuer: 'https://sso.example.com/realms/test' },
    });
    expect(sso.registeredOptions.scope).toEqual(
      expect.arrayContaining(['openid', 'profile', 'email', 'offline_access']),
    );
  });

  describe('GET /login', () => {
    it('redirects to the SSO authorization endpoint', async () => {
      sso.generateAuthorizationUri.mockImplementation((_req, _reply, cb) =>
        cb(null, 'https://sso.example.com/auth?client_id=client-id'),
      );
      app = await buildApp({});

      const res = await app.inject({ method: 'GET', url: '/login' });

      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('https://sso.example.com/auth?client_id=client-id');
    });

    it('does not redirect and logs when the authorization URI cannot be generated', async () => {
      const err = new Error('discovery failed');
      sso.generateAuthorizationUri.mockImplementation((_req, _reply, cb) => cb(err, ''));
      app = await buildApp({});

      const res = await app.inject({ method: 'GET', url: '/login' });

      expect(res.headers.location).toBeUndefined();
      // NOTE: the source calls reply.send(500), which sends "500" as the body
      // with a 200 status rather than setting a 500 status code.
      expect(res.body).toBe('500');
      expect(console.error).toHaveBeenCalledWith(err);
    });
  });

  describe('GET /auth/refresh-token', () => {
    it('exchanges the refresh token and stores the new token in the session', async () => {
      const session: Record<string, any> = { token: { access_token: 'old', refresh_token: 'r' } };
      sso.getNewAccessTokenUsingRefreshToken.mockResolvedValue({ token: { access_token: 'new' } });
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/refresh-token' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ token: { access_token: 'new' } });
      expect(sso.getNewAccessTokenUsingRefreshToken).toHaveBeenCalledWith(
        { access_token: 'old', refresh_token: 'r' },
        {},
      );
      expect(session.token).toEqual({ access_token: 'new' });
    });

    it('returns 500 and leaves the session untouched when the refresh fails', async () => {
      const session: Record<string, any> = { token: { access_token: 'old' } };
      sso.getNewAccessTokenUsingRefreshToken.mockRejectedValue(new Error('invalid_grant'));
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/refresh-token' });

      expect(res.statusCode).toBe(500);
      expect(session.token).toEqual({ access_token: 'old' });
    });
  });

  describe('GET /auth/refresh', () => {
    it('returns 401 NoSession when there is no token', async () => {
      app = await buildApp({});
      const res = await app.inject({ method: 'GET', url: '/auth/refresh' });
      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ message: 'NoSession' });
      expect(sso.userinfo).not.toHaveBeenCalled();
    });

    it('returns ValidToken when userinfo accepts the current access token', async () => {
      sso.userinfo.mockResolvedValue({ sub: 'u' });
      app = await buildApp({ token: { access_token: 'valid' } });

      const res = await app.inject({ method: 'GET', url: '/auth/refresh' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ message: 'ValidToken' });
      expect(sso.userinfo).toHaveBeenCalledWith('valid');
      expect(sso.getNewAccessTokenUsingRefreshToken).not.toHaveBeenCalled();
    });

    it('refreshes the token when userinfo rejects it', async () => {
      const session: Record<string, any> = { token: { access_token: 'expired' } };
      sso.userinfo.mockRejectedValue(new Error('401'));
      sso.getNewAccessTokenUsingRefreshToken.mockResolvedValue({ token: { access_token: 'fresh' } });
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/refresh' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ message: 'RefreshedToken', token: { access_token: 'fresh' } });
      expect(session.token).toEqual({ access_token: 'fresh' });
    });

    it('skips validation and refreshes when forceRefresh=true', async () => {
      const session: Record<string, any> = { token: { access_token: 'still-valid' } };
      sso.userinfo.mockResolvedValue({ sub: 'u' });
      sso.getNewAccessTokenUsingRefreshToken.mockResolvedValue({ token: { access_token: 'forced' } });
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/refresh?forceRefresh=true' });

      expect(res.json().message).toBe('RefreshedToken');
      expect(sso.userinfo).not.toHaveBeenCalled();
      expect(session.token).toEqual({ access_token: 'forced' });
    });

    it('validates normally when forceRefresh is not "true"', async () => {
      sso.userinfo.mockResolvedValue({ sub: 'u' });
      app = await buildApp({ token: { access_token: 'valid' } });
      const res = await app.inject({ method: 'GET', url: '/auth/refresh?forceRefresh=false' });
      expect(res.json()).toEqual({ message: 'ValidToken' });
    });

    it('returns 401 RefreshFailed when the refresh also fails', async () => {
      const session: Record<string, any> = { token: { access_token: 'expired' } };
      sso.userinfo.mockRejectedValue(new Error('401'));
      sso.getNewAccessTokenUsingRefreshToken.mockRejectedValue(new Error('invalid_grant'));
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/refresh' });

      expect(res.statusCode).toBe(401);
      expect(res.json()).toEqual({ message: 'RefreshFailed' });
      expect(session.token).toEqual({ access_token: 'expired' });
    });
  });

  describe('GET /auth/callback/oidc', () => {
    const userInfo = {
      sub: 'sub-123',
      email: 'jdoe@example.com',
      email_verified: true,
      family_name: 'Doe',
      given_name: 'Jane',
      name: 'Jane Doe',
      preferred_username: 'jdoe',
    };
    const tokenSet = { token: { access_token: 'access-abc', refresh_token: 'refresh-abc' } };

    beforeEach(() => {
      sso.getAccessTokenFromAuthorizationCodeFlow.mockResolvedValue(tokenSet);
      sso.userinfo.mockResolvedValue(userInfo);
    });

    it('stores user/token and redirects straight to the saved URL when the agent has consent', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: true, granted_at: '2026-03-04' }));
      const session: Record<string, any> = { redirectUri: '/chat/7?x=1' };
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/callback/oidc?code=abc&state=s' });

      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/chat/7?x=1');
      expect(sso.userinfo).toHaveBeenCalledWith('access-abc');
      expect(session.token).toEqual(tokenSet.token);
      expect(session.user).toMatchObject({
        sub: 'sub-123',
        preferred_username: 'jdoe',
        email: 'jdoe@example.com',
      });
      expect(session.consentApproved).toBe(true);
      expect(session.consentGrantedAt).toBe('2026-03-04');
      expect(session.postConsentRedirect).toBeUndefined();

      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('http://agent.test/personalization/consent');
      expect(init.headers).toEqual({ Authorization: 'Bearer access-abc' });
    });

    it('redirects to /consent and remembers the target when the agent reports no consent', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: false, granted_at: null }));
      const session: Record<string, any> = { redirectUri: '/chat/9', consentGrantedAt: 'stale' };
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('/consent');
      expect(session.consentApproved).toBe(false);
      expect(session).not.toHaveProperty('consentGrantedAt');
      expect(session.postConsentRedirect).toBe('/chat/9');
    });

    it('sanitises unsafe redirect targets to /', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: true, granted_at: 'g' }));
      app = await buildApp({ redirectUri: '//evil.example.com/phish' });

      const res = await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(res.headers.location).toBe('/');
    });

    it('defaults the post-consent redirect to / when none was saved', async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, {}));
      const session: Record<string, any> = {};
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(res.headers.location).toBe('/consent');
      expect(session.postConsentRedirect).toBe('/');
    });

    it('treats an unreachable agent as no consent', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const session: Record<string, any> = { redirectUri: '/x' };
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(res.headers.location).toBe('/consent');
      expect(session.consentApproved).toBe(false);
      expect(session.user).toBeDefined();
    });

    it('falls back to / when reading the saved redirect throws', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: false }));
      const session: Record<string, any> = {};
      Object.defineProperty(session, 'redirectUri', {
        get() {
          throw new Error('corrupt session');
        },
      });
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(res.headers.location).toBe('/consent');
      expect(session.postConsentRedirect).toBe('/');
      expect(console.error).toHaveBeenCalledWith(expect.objectContaining({ message: 'corrupt session' }));
    });

    it('returns an error message and stores nothing when the code exchange fails', async () => {
      sso.getAccessTokenFromAuthorizationCodeFlow.mockRejectedValue(new Error('bad code'));
      const session: Record<string, any> = {};
      app = await buildApp(session);

      const res = await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(res.json()).toEqual({ message: 'Some error occured!' });
      expect(session.user).toBeUndefined();
      expect(session.token).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('uses AGENT_HOST when no agent endpoint is configured', async () => {
      mockSettings.agent.endpoint = '';
      process.env.AGENT_HOST = 'http://env-agent:7000';
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: true, granted_at: 'g' }));
      app = await buildApp({});

      await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(fetchMock.mock.calls[0][0]).toBe('http://env-agent:7000/personalization/consent');
    });

    it('defaults to localhost:5002 when neither endpoint nor AGENT_HOST is set', async () => {
      mockSettings.agent.endpoint = '';
      fetchMock.mockResolvedValue(jsonResponse(200, { has_consent: true, granted_at: 'g' }));
      app = await buildApp({});

      await app.inject({ method: 'GET', url: '/auth/callback/oidc' });

      expect(fetchMock.mock.calls[0][0]).toBe('http://localhost:5002/personalization/consent');
    });
  });
});
