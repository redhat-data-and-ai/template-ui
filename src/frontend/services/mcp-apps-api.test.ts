import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./authenticated-fetch', async (importOriginal) => ({
  ...await importOriginal<typeof import('./authenticated-fetch')>(),
  authenticatedFetch: vi.fn(),
}));

vi.mock('../lib/app-paths', () => ({
  buildAgentApiUrl: (path: string) => `/api/proxy/agent${path}`,
}));

import * as authenticatedFetchModule from './authenticated-fetch';
import { authenticatedFetch } from './authenticated-fetch';
import {
  callMcpAppTool,
  listMcpAppResources,
  listMcpAppResourceTemplates,
  listMcpAppTools,
  McpAuthorizationRequired,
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

  it('shares a pending read during cooldown and blocks new requests', async () => {
    const server = 'cooldown-with-pending-read';
    const contents = { contents: [{ text: 'chart' }] };
    let finishRead!: (response: Response) => void;
    vi.mocked(authenticatedFetch)
      .mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }))
      .mockResolvedValueOnce(new Response('busy', { status: 503, headers: { 'Retry-After': '30' } }));

    const original = readMcpAppResource(server, 'ui://chart');
    await expect(listMcpAppTools(server)).rejects.toThrow('busy');
    const duplicate = readMcpAppResource(server, 'ui://chart');
    await expect(readMcpAppResource(server, 'ui://other')).rejects.toThrow('Try again');
    finishRead(Response.json(contents));
    await expect(Promise.all([original, duplicate])).resolves.toEqual([contents, contents]);
    expect(authenticatedFetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    { status: 429, retryAfter: '86400', seconds: 60 },
    { status: 503, retryAfter: '86400', seconds: 60 },
    { status: 503, retryAfter: null, seconds: 5 },
  ])('uses a local $seconds-second cooldown for status $status with Retry-After $retryAfter', async ({
    status, retryAfter, seconds,
  }) => {
    vi.useFakeTimers();
    try {
      const server = `cooldown-${status}-${retryAfter}`;
      vi.mocked(authenticatedFetch)
        .mockResolvedValueOnce(new Response(null, {
          status,
          headers: retryAfter === null ? {} : { 'Retry-After': retryAfter },
        }))
        .mockResolvedValueOnce(Response.json({ tools: [] }))
        .mockResolvedValueOnce(Response.json({ tools: [] }));

      await expect(listMcpAppTools(server)).rejects.toThrow(`Try again in ${seconds}s`);
      await expect(listMcpAppTools('another-server')).resolves.toEqual({ tools: [] });
      vi.advanceTimersByTime(seconds * 1000 - 1);
      await expect(listMcpAppTools(server)).rejects.toThrow('Try again in 1s');
      expect(authenticatedFetch).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1);
      await expect(listMcpAppTools(server)).resolves.toEqual({ tools: [] });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads fresh data after a successful tool call, even while an earlier read is pending', async () => {
    let finishOldRead!: (response: Response) => void;
    let finishNewRead!: (response: Response) => void;
    vi.mocked(authenticatedFetch)
      .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
      .mockResolvedValueOnce(Response.json({ content: [] }))
      .mockImplementationOnce(() => new Promise(resolve => { finishNewRead = resolve; }));

    const oldRead = readMcpAppResource('charts', 'ui://chart');
    await callMcpAppTool('charts', 'refresh');
    const newRead = readMcpAppResource('charts', 'ui://chart');
    const oldData = { contents: [{ text: 'old' }] };
    const newData = { contents: [{ text: 'new' }] };

    expect(authenticatedFetch).toHaveBeenCalledTimes(3);
    finishOldRead(Response.json(oldData));
    await expect(oldRead).resolves.toEqual(oldData);

    // Finishing the old read must not evict the replacement.
    const duplicate = readMcpAppResource('charts', 'ui://chart');
    finishNewRead(Response.json(newData));
    await expect(Promise.all([newRead, duplicate])).resolves.toEqual([newData, newData]);
    expect(authenticatedFetch).toHaveBeenCalledTimes(3);
  });

  it('starts a fresh read after a tool call fails while an earlier read is pending', async () => {
    let finishOldRead!: (response: Response) => void;
    const oldData = { contents: [{ text: 'old' }] };
    const newData = { contents: [{ text: 'new' }] };
    vi.mocked(authenticatedFetch)
      .mockImplementationOnce(() => new Promise(resolve => { finishOldRead = resolve; }))
      .mockResolvedValueOnce(new Response('tool failed', { status: 502 }))
      .mockResolvedValueOnce(Response.json(newData));

    const oldRead = readMcpAppResource('charts', 'ui://chart');
    await expect(callMcpAppTool('charts', 'refresh')).rejects.toThrow('tool failed');
    const newRead = readMcpAppResource('charts', 'ui://chart');
    finishOldRead(Response.json(oldData));

    await expect(Promise.all([oldRead, newRead])).resolves.toEqual([oldData, newData]);
    expect(authenticatedFetch).toHaveBeenCalledTimes(3);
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
        handleRateLimit: false,
        handleAuth: false,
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
        handleRateLimit: false,
        handleAuth: false,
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
        handleRateLimit: false,
        handleAuth: false,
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
        handleRateLimit: false,
        handleAuth: false,
        body: JSON.stringify({ cursor: 'c0' }),
      },
    );
    expect(result.tools?.[0]?.name).toBe('show_chart');
    expect(result.tools?.[0]?.inputSchema).toEqual({ type: 'object' });
    expect(result.nextCursor).toBe('page-2');
  });

  it('turns a document-server sign-in response into a named error', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({
        error: 'authorization_required',
        mcp_name: 'unstructured-mcp',
        connect_url: '/mcp/unstructured-mcp/connect',
      }), { status: 401, headers: { 'Content-Type': 'application/json' } }),
    );

    const notify = vi.spyOn(authenticatedFetchModule, 'notifySessionExpired').mockImplementation(() => undefined);
    const error = await listMcpAppTools('unstructured-mcp').catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(McpAuthorizationRequired);
    expect((error as McpAuthorizationRequired).mcpName).toBe('unstructured-mcp');
    expect(notify).not.toHaveBeenCalled();
    notify.mockRestore();
  });

  it('leaves an app-session 401 as a normal failure', async () => {
    vi.mocked(authenticatedFetch).mockResolvedValue(
      new Response(JSON.stringify({ error: 'Not authenticated' }), { status: 401 }),
    );

    const notify = vi.spyOn(authenticatedFetchModule, 'notifySessionExpired').mockImplementation(() => undefined);
    const error = await callMcpAppTool('unstructured-mcp', 'get_citation_image', {}).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(McpAuthorizationRequired);
    expect(notify).toHaveBeenCalledOnce();
    notify.mockRestore();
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
        handleRateLimit: false,
        handleAuth: false,
        body: JSON.stringify({ name: 'refresh_showcase', arguments: { topic: 'a' } }),
      },
    );
    expect(result.structuredContent).toEqual({ ok: true });
  });
});
