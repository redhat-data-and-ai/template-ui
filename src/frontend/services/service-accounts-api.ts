import { buildAppPath } from '../lib/app-paths';

type Credentials = { username: string; password: string };

async function accountRequest<T>(method: string, name?: string, credentials?: Credentials & { sa_name?: string }): Promise<T> {
  const suffix = name ? `/${encodeURIComponent(name)}` : '';
  const response = await fetch(buildAppPath(`/api/schedules/service-accounts${suffix}`), {
    method,
    redirect: 'error',
    headers: credentials ? { 'Content-Type': 'application/json' } : undefined,
    body: credentials ? JSON.stringify(credentials) : undefined,
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(error?.detail || `Service account request failed (HTTP ${response.status}).`);
  }
  return response.json();
}

export async function listServiceAccounts(): Promise<string[]> {
  const accounts = await accountRequest<{ sa_name: string }[]>('GET');
  return accounts.map(({ sa_name }) => sa_name);
}

export async function registerServiceAccount(name: string, credentials: Credentials) {
  await accountRequest('POST', undefined, { sa_name: name, ...credentials });
}

export async function rotateServiceAccount(name: string, credentials: Credentials) {
  await accountRequest('PUT', name, credentials);
}

export async function deleteServiceAccount(name: string) {
  await accountRequest('DELETE', name);
}
