import { buildAppPath } from '../lib/app-paths';

export type OverlapPolicy = 'skip' | 'allow' | 'cancel';

export interface CreateWorkflowInput {
  name: string;
  prompt: string;
  cron: string;
  service_account: string;
  description?: string;
  timeout_minutes?: number;
  retries?: number;
  notification?: NotificationConfig;
  auto_approve?: boolean;
  consent_accepted?: boolean;
  schedule?: { overlap_policy?: OverlapPolicy };
}

export interface NotificationConfig {
  on_success?: boolean;
  on_failure?: boolean;
  on_timeout?: boolean;
  on_approval?: boolean;
  channels?: string[];
  email_recipients?: string;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  status: string;
  cron?: string;
  next_run?: string;
  last_run?: string;
  interval_minutes?: number;
  created_by?: string;
}

export interface WorkflowQuota {
  used: number;
  limit: number;
  remaining: number;
  can_create: boolean;
}

export interface WorkflowRun {
  run_id: string;
  workflow_id: string;
  status: string;
  start_time: string;
  close_time?: string;
}

// Resolve per call: the UI is served under a per-agent base path (e.g. /preprod/<org>/<agent>).
const base = (): string => buildAppPath('/api/workflows');

async function wfFetch(path: string, init?: RequestInit): Promise<Response> {
  const method = init?.method?.toUpperCase() || 'GET';
  const needsContentType = method !== 'GET' && method !== 'HEAD' && method !== 'DELETE';
  const headers: Record<string, string> = { ...(init?.headers as Record<string, string>) };
  if (needsContentType) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(path, { ...init, headers, credentials: 'include' });
  if (response.status === 401) {
    try {
      const refreshRes = await fetch(buildAppPath('/auth/refresh'), { credentials: 'include' });
      if (refreshRes.ok) {
        return fetch(path, { ...init, headers, credentials: 'include' });
      }
    } catch { /* network error — fall through to login redirect */ }
    window.location.href = buildAppPath('/auth/login');
  }
  return response;
}

async function checkToolError(res: Response, fallback: string): Promise<void> {
  const body = await res.json().catch(() => ({}));
  if (body.status === 'error') {
    throw new Error(body.message || fallback);
  }
}

export async function listWorkflows(): Promise<WorkflowSummary[]> {
  const res = await wfFetch(base());
  if (!res.ok) {
    throw new Error(`Failed to load schedules (HTTP ${res.status})`);
  }
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

export async function createWorkflow(input: CreateWorkflowInput): Promise<{ id: string; status: string }> {
  const res = await wfFetch(base(), { method: 'POST', body: JSON.stringify(input) });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Failed' }));
    throw new Error(err.detail || 'Failed to create schedule');
  }
  return res.json();
}

export interface WorkflowDetail {
  id: string;
  name: string;
  prompt: string;
  description: string;
  cron: string | null;
  service_account: string;
  timeout_minutes: number;
  retries: number;
  auto_approve: boolean;
  paused: boolean;
  notification?: NotificationConfig;
  schedule?: { overlap_policy?: OverlapPolicy };
}

export async function getWorkflow(id: string): Promise<WorkflowDetail> {
  const res = await wfFetch(`${base()}/${encodeURIComponent(id)}`);
  if (!res.ok) {
    throw new Error(`Failed to load schedule details (HTTP ${res.status})`);
  }
  return res.json();
}

export async function updateWorkflow(id: string, updates: {
  prompt?: string; cron?: string; service_account?: string;
  description?: string; timeout_minutes?: number; retries?: number;
  notification?: NotificationConfig; schedule?: { overlap_policy?: OverlapPolicy };
}): Promise<void> {
  const res = await wfFetch(`${base()}/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(updates) });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Failed' }));
    throw new Error(err.detail || err.message || 'Failed to update schedule');
  }
}

export async function deleteWorkflow(id: string): Promise<void> {
  const res = await wfFetch(`${base()}/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Failed' }));
    throw new Error(err.detail || err.message || 'Failed to delete schedule');
  }
  await checkToolError(res, 'Failed to delete schedule');
}

export async function triggerWorkflow(id: string): Promise<void> {
  const res = await wfFetch(`${base()}/${encodeURIComponent(id)}/trigger`, { method: 'POST', body: '{}' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Failed' }));
    throw new Error(err.detail || err.message || 'Failed to trigger workflow');
  }
  await checkToolError(res, 'Failed to trigger workflow');
}

export async function pauseWorkflow(id: string): Promise<void> {
  const res = await wfFetch(`${base()}/${encodeURIComponent(id)}/pause`, { method: 'POST', body: '{}' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Failed' }));
    throw new Error(err.detail || err.message || 'Failed to pause schedule');
  }
  await checkToolError(res, 'Failed to pause schedule');
}

export async function resumeWorkflow(id: string): Promise<void> {
  const res = await wfFetch(`${base()}/${encodeURIComponent(id)}/resume`, { method: 'POST', body: '{}' });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ detail: 'Failed' }));
    throw new Error(err.detail || err.message || 'Failed to resume schedule');
  }
  await checkToolError(res, 'Failed to resume schedule');
}

export async function listWorkflowRuns(id: string): Promise<WorkflowRun[]> {
  const res = await wfFetch(`${base()}/${encodeURIComponent(id)}/runs`);
  if (!res.ok) {
    throw new Error(`Failed to load workflow runs (HTTP ${res.status})`);
  }
  return res.json();
}

export async function getWorkflowQuota(): Promise<WorkflowQuota> {
  const unlimited: WorkflowQuota = { used: 0, limit: 0, remaining: -1, can_create: true };
  try {
    const res = await wfFetch(`${base()}/quota`);
    if (!res.ok) {
      return unlimited;
    }
    return await res.json();
  } catch {
    return unlimited;
  }
}
