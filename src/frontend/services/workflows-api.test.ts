import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorkflow,
  getWorkflowQuota,
  listWorkflows,
  triggerWorkflow,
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
