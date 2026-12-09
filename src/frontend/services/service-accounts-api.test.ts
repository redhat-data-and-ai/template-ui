import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  deleteServiceAccount,
  listServiceAccounts,
  registerServiceAccount,
  rotateServiceAccount,
} from './service-accounts-api';

const accountsPath = '/api/schedules/service-accounts';

describe('service-accounts-api', () => {
  let api: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    api = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', api);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists account names', async () => {
    api.mockResolvedValue(Response.json([{ sa_name: 'reports' }, { sa_name: 'billing' }]));
    await expect(listServiceAccounts()).resolves.toEqual(['reports', 'billing']);
    expect(api).toHaveBeenCalledWith(accountsPath, {
      method: 'GET', redirect: 'error', headers: undefined, body: undefined,
    });
  });

  it('registers an account with a JSON body', async () => {
    api.mockResolvedValue(Response.json({ sa_name: 'reports' }, { status: 201 }));
    await expect(registerServiceAccount({ username: 'reports', password: 'pw' })).resolves.toBe('reports');
    expect(api).toHaveBeenCalledWith(accountsPath, expect.objectContaining({
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'reports', password: 'pw' }),
    }));
  });

  it('encodes the account name when rotating and deleting', async () => {
    api.mockImplementation(async () => Response.json({ sa_name: 'a b' }));
    await rotateServiceAccount('a b', 'pw');
    await deleteServiceAccount('a b');
    expect(api.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`${accountsPath}/a%20b`, 'PUT'],
      [`${accountsPath}/a%20b`, 'DELETE'],
    ]);
  });

  it('throws the server detail on failure', async () => {
    api.mockResolvedValue(Response.json({ detail: 'A service account with that name already exists.' }, { status: 409 }));
    await expect(registerServiceAccount({ username: 'reports', password: 'pw' }))
      .rejects.toThrow('A service account with that name already exists.');
  });

  it.each([
    ['a non-JSON body', new Response('bad gateway', { status: 502 })],
    ['a body without detail', Response.json({}, { status: 502 })],
  ])('falls back to the HTTP status for %s', async (_label, response) => {
    api.mockResolvedValue(response);
    await expect(listServiceAccounts()).rejects.toThrow('Service account request failed (HTTP 502).');
  });
});
