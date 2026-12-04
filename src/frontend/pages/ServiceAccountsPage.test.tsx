import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceAccountsPage } from './ServiceAccountsPage';
import { WorkflowsPage } from './WorkflowsPage';

const accountsPath = '/api/schedules/service-accounts';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.APP_DATA.userRole = null;
});

describe('workflow service accounts', () => {
  it('registers a new account in the workflow form without losing the draft', async () => {
    window.APP_DATA.userRole = 'builders';
    const api = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (url === '/api/workflows/quota') return Response.json({ used: 0, limit: 2, remaining: 2, can_create: true });
      if (options?.method === 'POST') return Response.json({}, { status: 201 });
      return Response.json([]);
    });
    vi.stubGlobal('fetch', api);
    const user = userEvent.setup();
    render(<MemoryRouter><WorkflowsPage /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Create your first workflow' }));
    await user.type(screen.getByLabelText(/Workflow Name/), 'report');
    await user.type(screen.getByLabelText(/Prompt/), 'Write a report');
    await user.type(screen.getByLabelText(/Cron Schedule/), '0 9 * * *');
    await user.click(await screen.findByRole('button', { name: 'Create new' }));
    await user.type(screen.getByLabelText(/Account name/), 'reports');
    await user.type(screen.getByLabelText('Service account username'), 'report-user');
    await user.type(screen.getByLabelText('Service account password'), 'fixture-password');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByRole('combobox', { name: /Service Account/ })).toHaveValue('reports');
    expect(screen.getByLabelText(/Prompt/)).toHaveValue('Write a report');
    await user.click(screen.getByRole('button', { name: 'Create Workflow' }));
    const request = api.mock.calls.find(([url, init]) => url === '/api/workflows' && init?.method === 'POST');
    const body = JSON.parse(String(request?.[1]?.body));
    expect(body).toMatchObject({ name: 'report', service_account: 'reports' });
    expect(JSON.stringify(body)).not.toContain('fixture-password');
  });

  it('shows affected workflows before sending DELETE', async () => {
    const api = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (options?.method === 'DELETE') return Response.json({ sa_name: 'reports' });
      if (url === accountsPath) return Response.json([{ sa_name: 'reports' }]);
      if (url === '/api/workflows') return Response.json([{ id: 'sched-org:agent:owner:report', name: 'report', status: 'active' }]);
      if (url === '/api/workflows/report') return Response.json({ name: 'report', service_account: 'reports' });
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal('fetch', api);
    const user = userEvent.setup();
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Delete reports' }));
    expect(await screen.findByText('report')).toBeVisible();
    expect(api.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Delete account' }));
    expect(await screen.findByText('No service accounts registered.')).toBeVisible();
    expect(api).toHaveBeenCalledWith(`${accountsPath}/reports`, expect.objectContaining({ method: 'DELETE' }));
  });
});
