import { describe, expect, it } from 'vitest';
import { sandboxServer } from '../sandbox.js';
import { appOrigin } from '../utils/mcp-apps-csp.js';

describe('isolated MCP Apps origin', () => {
  it.each(['https://*.test', 'http://example.test', 'https://user@example.test',
    'https://example.test/other', 'https://example.test?next', 'null'])(
    'rejects ambiguous or insecure origin %s', origin => expect(() => appOrigin(origin)).toThrow());

  it('supports exact HTTPS and local development origins', () => {
    expect(appOrigin('https://chat.example.test/')).toBe('https://chat.example.test');
    expect(appOrigin('http://127.0.0.1:18181')).toBe('http://127.0.0.1:18181');
    expect(appOrigin('http://localhost:8080')).toBe('http://localhost:8080');
  });

  it('exposes just two assets and pins the trusted parent in query and CSP', async () => {
    const origin = 'https://chat.example.test';
    const server = await sandboxServer(origin);
    try {
      for (const url of ['/', '/api/config/features', '/api/proxy/agent/threads']) {
        expect((await server.inject({ url })).statusCode).toBe(404);
      }
      const url = '/sandbox_proxy.html';
      expect((await server.inject({ url })).statusCode).toBe(403);
      expect((await server.inject({ url, query: {hostOrigin: origin + '.other'} })).statusCode).toBe(403);
      const res = await server.inject({ url, query: {hostOrigin: origin} });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-security-policy']).toContain('frame-ancestors ' + origin);
      expect(res.headers['set-cookie']).toBeUndefined();
      expect(res.headers['permissions-policy']).toContain('camera=()');
      expect((await server.inject({ url: '/sandbox_proxy.js' })).statusCode).toBe(200);
    } finally {
      await server.close();
    }
  });
});
