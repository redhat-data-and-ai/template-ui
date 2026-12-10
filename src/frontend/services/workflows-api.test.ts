import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkflow,
  deleteWorkflow,
  getWorkflow,
  getWorkflowQuota,
  listWorkflowRuns,
  listWorkflows,
  pauseWorkflow,
  resumeWorkflow,
  triggerWorkflow,
  updateWorkflow,
} from './workflows-api';

function setBasePath(basePath: string) {
  (window as Window & { APP_DATA: { basePath: string } }).APP_DATA = { basePath };
}

function lastFetchUrl(): string {
  const calls = vi.mocked(fetch).mock.calls;
  return calls[calls.length - 1][0] as string;
}

describe('workflows-api base path', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setBasePath('/');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([]),
    }));
  });

  it('calls /api/workflows when served at the root', async () => {
    await listWorkflows();

    expect(lastFetchUrl()).toBe('/api/workflows');
  });

  it('prefixes list calls with the application base path', async () => {
    setBasePath('/preprod/org/agent');

    await listWorkflows();

    expect(lastFetchUrl()).toBe('/preprod/org/agent/api/workflows');
  });

  it('prefixes create calls with the application base path', async () => {
    setBasePath('/preprod/org/agent');

    await createWorkflow({ name: 'wf', prompt: 'hi', cron: '0 9 * * *', service_account: 'sa' });

    expect(lastFetchUrl()).toBe('/preprod/org/agent/api/workflows');
    expect(vi.mocked(fetch).mock.calls[0][1]?.method).toBe('POST');
  });

  it('prefixes per-workflow calls with the application base path', async () => {
    setBasePath('/preprod/org/agent');

    await triggerWorkflow('wf-1').catch(() => undefined);

    expect(lastFetchUrl()).toBe('/preprod/org/agent/api/workflows/wf-1/trigger');
  });

  it('prefixes the quota call with the application base path', async () => {
    setBasePath('/preprod/org/agent');

    await getWorkflowQuota().catch(() => undefined);

    expect(lastFetchUrl()).toBe('/preprod/org/agent/api/workflows/quota');
  });
});

function mockResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: body === undefined
      ? () => Promise.reject(new SyntaxError('no body'))
      : () => Promise.resolve(body),
  } as Response;
}

function respondWith(status: number, body?: unknown) {
  vi.mocked(fetch).mockResolvedValue(mockResponse(status, body));
}

function lastFetchInit(): RequestInit {
  const calls = vi.mocked(fetch).mock.calls;
  return calls[calls.length - 1][1] as RequestInit;
}

describe('workflows-api requests', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setBasePath('/');
    vi.stubGlobal('fetch', vi.fn());
  });

  it('sends JSON content type and credentials for POST requests', async () => {
    respondWith(200, { id: 'wf-1', status: 'created' });

    const result = await createWorkflow({ name: 'wf', prompt: 'p', cron: '* * * * *', service_account: 'sa' });

    expect(result).toEqual({ id: 'wf-1', status: 'created' });
    const init = lastFetchInit();
    expect(init.credentials).toBe('include');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('does not send a content type for GET or DELETE requests', async () => {
    respondWith(200, []);
    await listWorkflows();
    expect(lastFetchInit().headers).toEqual({});

    respondWith(200, {});
    await deleteWorkflow('wf-1');
    expect(lastFetchInit().method).toBe('DELETE');
    expect(lastFetchInit().headers).toEqual({});
  });

  describe('on 401', () => {
    const originalLocation = globalThis.location;

    beforeEach(() => {
      Object.defineProperty(globalThis, 'location', {
        value: { href: '/', pathname: '/' },
        writable: true,
        configurable: true,
      });
    });

    afterEach(() => {
      Object.defineProperty(globalThis, 'location', {
        value: originalLocation,
        writable: true,
        configurable: true,
      });
    });

    it('silently refreshes the token and retries the original request on success', async () => {
      setBasePath('/preprod/org/agent');
      const workflows = [{ id: 'a', name: 'A', status: 'active' }];
      vi.mocked(fetch)
        .mockResolvedValueOnce(mockResponse(401, {}))
        .mockResolvedValueOnce(mockResponse(200, {}))
        .mockResolvedValueOnce(mockResponse(200, workflows));

      const result = await listWorkflows();

      expect(result).toEqual(workflows);
      const calls = vi.mocked(fetch).mock.calls;
      expect(calls[1][0]).toBe('/preprod/org/agent/auth/refresh');
    });

    it('redirects to login when silent refresh fails', async () => {
      setBasePath('/preprod/org/agent');
      vi.mocked(fetch)
        .mockResolvedValueOnce(mockResponse(401, {}))
        .mockResolvedValueOnce(mockResponse(401, {}));

      await expect(listWorkflows()).rejects.toThrow('Failed to load schedules (HTTP 401)');

      expect(globalThis.location.href).toBe('/preprod/org/agent/auth/login');
    });
  });

  describe('listWorkflows', () => {
    it('returns the workflow array', async () => {
      const workflows = [{ id: 'a', name: 'A', status: 'active' }];
      respondWith(200, workflows);

      await expect(listWorkflows()).resolves.toEqual(workflows);
    });

    it('returns an empty list when the response is not an array', async () => {
      respondWith(200, { items: [] });

      await expect(listWorkflows()).resolves.toEqual([]);
    });

    it('throws with the HTTP status on failure', async () => {
      respondWith(500, {});

      await expect(listWorkflows()).rejects.toThrow('Failed to load schedules (HTTP 500)');
    });
  });

  describe('createWorkflow', () => {
    const input = { name: 'wf', prompt: 'p', cron: '* * * * *', service_account: 'sa' };

    it('throws the server detail on failure', async () => {
      respondWith(400, { detail: 'Quota exceeded' });

      await expect(createWorkflow(input)).rejects.toThrow('Quota exceeded');
    });

    it('falls back to a generic message when the error has no detail', async () => {
      respondWith(400, {});

      await expect(createWorkflow(input)).rejects.toThrow('Failed to create schedule');
    });

    it('uses the parse fallback when the error body is not JSON', async () => {
      respondWith(502);

      await expect(createWorkflow(input)).rejects.toThrow('Failed');
    });
  });

  describe('getWorkflow', () => {
    it('fetches an encoded workflow id and returns its details', async () => {
      respondWith(200, { id: 'a b', name: 'A' });

      await expect(getWorkflow('a b')).resolves.toEqual({ id: 'a b', name: 'A' });
      expect(lastFetchUrl()).toBe('/api/workflows/a%20b');
    });

    it('throws with the HTTP status on failure', async () => {
      respondWith(404, {});

      await expect(getWorkflow('x')).rejects.toThrow('Failed to load schedule details (HTTP 404)');
    });
  });

  describe('updateWorkflow', () => {
    it('PUTs the updates', async () => {
      respondWith(200, {});

      await expect(updateWorkflow('wf-1', { prompt: 'new' })).resolves.toBeUndefined();
      expect(lastFetchUrl()).toBe('/api/workflows/wf-1');
      expect(lastFetchInit().method).toBe('PUT');
      expect(lastFetchInit().body).toBe(JSON.stringify({ prompt: 'new' }));
    });

    it('prefers detail, then message, then a generic error', async () => {
      respondWith(400, { detail: 'Bad cron', message: 'ignored' });
      await expect(updateWorkflow('wf-1', {})).rejects.toThrow('Bad cron');

      respondWith(400, { message: 'Tool failed' });
      await expect(updateWorkflow('wf-1', {})).rejects.toThrow('Tool failed');

      respondWith(400, {});
      await expect(updateWorkflow('wf-1', {})).rejects.toThrow('Failed to update schedule');

      respondWith(502);
      await expect(updateWorkflow('wf-1', {})).rejects.toThrow('Failed');
    });
  });

  // Endpoints that also surface tool-level errors reported with HTTP 200.
  const toolActions = [
    { label: 'deleteWorkflow', fn: deleteWorkflow, path: '/api/workflows/wf-1', fallback: 'Failed to delete schedule' },
    { label: 'triggerWorkflow', fn: triggerWorkflow, path: '/api/workflows/wf-1/trigger', fallback: 'Failed to trigger workflow' },
    { label: 'pauseWorkflow', fn: pauseWorkflow, path: '/api/workflows/wf-1/pause', fallback: 'Failed to pause schedule' },
    { label: 'resumeWorkflow', fn: resumeWorkflow, path: '/api/workflows/wf-1/resume', fallback: 'Failed to resume schedule' },
  ];

  describe.each(toolActions)('$label', ({ fn, path, fallback }) => {
    it('resolves on success', async () => {
      respondWith(200, { status: 'ok' });

      await expect(fn('wf-1')).resolves.toBeUndefined();
      expect(lastFetchUrl()).toBe(path);
    });

    it('resolves when the success body is not JSON', async () => {
      respondWith(204);

      await expect(fn('wf-1')).resolves.toBeUndefined();
    });

    it('throws the tool error message reported with HTTP 200', async () => {
      respondWith(200, { status: 'error', message: 'Workflow not found' });

      await expect(fn('wf-1')).rejects.toThrow('Workflow not found');
    });

    it('throws the fallback for a tool error without a message', async () => {
      respondWith(200, { status: 'error' });

      await expect(fn('wf-1')).rejects.toThrow(fallback);
    });

    it('prefers detail, then message, then the fallback on HTTP errors', async () => {
      respondWith(500, { detail: 'Server down' });
      await expect(fn('wf-1')).rejects.toThrow('Server down');

      respondWith(500, { message: 'Temporal unavailable' });
      await expect(fn('wf-1')).rejects.toThrow('Temporal unavailable');

      respondWith(500, {});
      await expect(fn('wf-1')).rejects.toThrow(fallback);

      respondWith(500);
      await expect(fn('wf-1')).rejects.toThrow('Failed');
    });
  });

  describe('listWorkflowRuns', () => {
    it('returns the runs for a workflow', async () => {
      const runs = [{ run_id: 'r1', workflow_id: 'wf-1', status: 'done', start_time: 't' }];
      respondWith(200, runs);

      await expect(listWorkflowRuns('wf-1')).resolves.toEqual(runs);
      expect(lastFetchUrl()).toBe('/api/workflows/wf-1/runs');
    });

    it('throws with the HTTP status on failure', async () => {
      respondWith(503, {});

      await expect(listWorkflowRuns('wf-1')).rejects.toThrow('Failed to load workflow runs (HTTP 503)');
    });
  });

  describe('getWorkflowQuota', () => {
    const unlimited = { used: 0, limit: 0, remaining: -1, can_create: true };

    it('returns the server quota', async () => {
      const quota = { used: 2, limit: 5, remaining: 3, can_create: true };
      respondWith(200, quota);

      await expect(getWorkflowQuota()).resolves.toEqual(quota);
    });

    it('treats an HTTP error as unlimited', async () => {
      respondWith(500, {});

      await expect(getWorkflowQuota()).resolves.toEqual(unlimited);
    });

    it('treats a network failure as unlimited', async () => {
      vi.mocked(fetch).mockRejectedValue(new TypeError('network'));

      await expect(getWorkflowQuota()).resolves.toEqual(unlimited);
    });

    it('treats an unparseable body as unlimited', async () => {
      respondWith(200);

      await expect(getWorkflowQuota()).resolves.toEqual(unlimited);
    });
  });
});
