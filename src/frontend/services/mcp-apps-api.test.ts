import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./authenticated-fetch', async (importOriginal) => ({
  ...await importOriginal<typeof import('./authenticated-fetch')>(),
  authenticatedFetch: vi.fn(),
}));

vi.mock('../lib/app-paths', () => ({
  buildAgentApiUrl: (path: string) => `/api/proxy/agent${path}`,
}));

import { authenticatedFetch } from './authenticated-fetch';
import {
  callMcpAppTool,
  listMcpAppResources,
  listMcpAppResourceTemplates,
  listMcpAppTools,
  readMcpAppResource,
} from './mcp-apps-api';

describe('mcp-apps-api', () => {
  beforeEach(() => {
    vi.mocked(authenticatedFetch).mockReset();
  });

  it('shares concurrent identical reads', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(Response.json({ contents: [] }));
    await Promise.all([
      readMcpAppResource('charts', 'ui://chart'),
      readMcpAppResource('charts', 'ui://chart'),
    ]);
    expect(authenticatedFetch).toHaveBeenCalledTimes(1);
  });

  it('honors a 503 cooldown across operations on the same server', async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(authenticatedFetch)
        .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '30' } }))
        .mockResolvedValueOnce(Response.json({ tools: [] }));
      await expect(readMcpAppResource('busy-server', 'ui://chart')).rejects.toThrow('busy');
      await expect(listMcpAppTools('busy-server')).rejects.toThrow('30s');
      expect(authenticatedFetch).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30_000);
      await expect(listMcpAppTools('busy-server')).resolves.toEqual({ tools: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('readMcpAppResource posts any resource uri to the proxy', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ contents: [{ text: '{"ok":true}' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await readMcpAppResource('charts', 'showcase://sample.json');

    expect(authenticatedFetch).toHaveBeenCalledWith(
      '/api/proxy/agent/mcp/charts/resources/read',
      {
        method: 'POST',
        body: JSON.stringify({ uri: 'showcase://sample.json' }),
      },
    );
    expect(result.contents?.[0]?.text).toBe('{"ok":true}');
  });

  it('readMcpAppResource rejects empty uri before fetch', async () => {
    await expect(readMcpAppResource('charts', '')).rejects.toThrow(/uri is required/);
    expect(authenticatedFetch).not.toHaveBeenCalled();
  });

  it('readMcpAppResource rejects non-OK responses with body text', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response('upstream boom', { status: 502 }),
    );

    await expect(readMcpAppResource('charts', 'ui://x')).rejects.toThrow(/upstream boom/);
  });

  it('listMcpAppResources posts to resources/list', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ resources: [{ uri: 'showcase://sample.json' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await listMcpAppResources('charts', 'next');

    expect(authenticatedFetch).toHaveBeenCalledWith(
      '/api/proxy/agent/mcp/charts/resources/list',
      {
        method: 'POST',
        body: JSON.stringify({ cursor: 'next' }),
      },
    );
    expect(result.resources?.[0]?.uri).toBe('showcase://sample.json');
  });

  it('listMcpAppResourceTemplates posts to resources/templates/list', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(
        JSON.stringify({ resourceTemplates: [{ uriTemplate: 'showcase://{id}' }] }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const result = await listMcpAppResourceTemplates('charts', 'c1');

    expect(authenticatedFetch).toHaveBeenCalledWith(
      '/api/proxy/agent/mcp/charts/resources/templates/list',
      {
        method: 'POST',
        body: JSON.stringify({ cursor: 'c1' }),
      },
    );
    expect(result.resourceTemplates?.[0]?.uriTemplate).toBe('showcase://{id}');
  });

  it('listMcpAppTools posts cursor and returns tools for schema resolution', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          tools: [{ name: 'show_chart', inputSchema: { type: 'object' } }],
          nextCursor: 'page-2',
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      ),
    );

    const result = await listMcpAppTools('charts', 'c0');

    expect(authenticatedFetch).toHaveBeenCalledWith(
      '/api/proxy/agent/mcp/charts/tools/list',
      {
        method: 'POST',
        body: JSON.stringify({ cursor: 'c0' }),
      },
    );
    expect(result.tools?.[0]?.name).toBe('show_chart');
    expect(result.tools?.[0]?.inputSchema).toEqual({ type: 'object' });
    expect(result.nextCursor).toBe('page-2');
  });

  it('callMcpAppTool posts tool name and arguments', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ content: [], structuredContent: { ok: true } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const result = await callMcpAppTool('charts', 'refresh_showcase', { topic: 'a' });

    expect(authenticatedFetch).toHaveBeenCalledWith(
      '/api/proxy/agent/mcp/charts/tools/call',
      {
        method: 'POST',
        body: JSON.stringify({ name: 'refresh_showcase', arguments: { topic: 'a' } }),
      },
    );
    expect(result.structuredContent).toEqual({ ok: true });
  });
});
