import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceAccountsPage } from './ServiceAccountsPage';
import { WorkflowsPage } from './WorkflowsPage';

const accountsPath = '/api/schedules/service-accounts';
const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (!showModal) Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  window.APP_DATA.userRole = null;
});

describe('workflow service accounts', () => {
  it('registers a new account in the workflow form without losing the draft', async () => {
    if (!showModal) {
      Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
        configurable: true,
        value(this: HTMLDialogElement) { this.open = true; },
      });
    }
    window.APP_DATA.userRole = 'builders';
    const api = vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (url === '/api/workflows/quota') return Response.json({ used: 0, limit: 2, remaining: 2, can_create: true });
      if (url === accountsPath && options?.method === 'POST') return Response.json({ sa_name: 'report-user' }, { status: 201 });
      if (options?.method === 'POST') return Response.json({}, { status: 201 });
      return Response.json([]);
    });
    vi.stubGlobal('fetch', api);
    const user = userEvent.setup();
    render(<MemoryRouter><WorkflowsPage /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Create your first schedule' }));
    await user.type(screen.getByLabelText(/Schedule Name/), 'report');
    await user.type(screen.getByLabelText(/Prompt/), 'Write a report');
    // Schedule builder defaults to 'daily' at 09:00, generating a valid cron automatically
    await user.click(await screen.findByRole('button', { name: 'Create new' }));
    expect(screen.getByRole('dialog', { name: 'Create service account' })).toHaveAttribute('open');
    expect(screen.queryByLabelText(/^Account name$/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText('Service account username'), 'report-user');
    await user.type(screen.getByLabelText('Service account password'), 'fixture-password');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByRole('combobox', { name: /Service Account/ })).toHaveValue('report-user');
    expect(screen.getByLabelText(/Prompt/)).toHaveValue('Write a report');
    const scheduleForm = screen.getByLabelText(/Schedule Name/).closest('form')!;
    const submit = within(scheduleForm).getByRole('button', { name: 'Create Schedule' });
    expect(submit).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /I accept responsibility/ }));
    expect(submit).toBeDisabled();
    await user.click(screen.getByRole('checkbox', { name: /Auto-approve tool calls/ }));
    await user.click(submit);
    const request = api.mock.calls.find(([url, init]) => url === '/api/workflows' && init?.method === 'POST');
    const body = JSON.parse(String(request?.[1]?.body));
    expect(body).toMatchObject({ name: 'report', service_account: 'report-user', consent_accepted: true, auto_approve: true });
    expect(JSON.stringify(body)).not.toContain('fixture-password');
  });

  it('shows affected schedules before sending DELETE', async () => {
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

  it('rotates the password with a read-only username', async () => {
    const api = vi.fn<typeof fetch>().mockImplementation(async (_url, options) =>
      options?.method === 'PUT' ? Response.json({ sa_name: 'reports' }) : Response.json([{ sa_name: 'reports' }]));
    vi.stubGlobal('fetch', api);
    const user = userEvent.setup();
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Rotate credentials for reports' }));
    const username = screen.getByLabelText('Service account username');
    expect(username).toHaveValue('reports');
    expect(username).toHaveAttribute('readonly');
    await user.type(screen.getByLabelText('Service account password'), 'new-password');
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));
    expect(api).toHaveBeenCalledWith(`${accountsPath}/reports`, expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ password: 'new-password' }),
    }));
  });

  it('ignores an account list requested before a successful deletion', async () => {
    let resolveRefresh!: (response: Response) => void;
    const pendingRefresh = new Promise<Response>(resolve => { resolveRefresh = resolve; });
    const accounts = [{ sa_name: 'reports' }];
    let initialList = true;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (options?.method === 'DELETE') return Response.json({ sa_name: 'reports' });
      if (url === '/api/workflows') return Response.json([]);
      if (initialList) {
        initialList = false;
        return Response.json(accounts);
      }
      return pendingRefresh;
    }));
    const user = userEvent.setup();
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    await screen.findByRole('button', { name: 'Delete reports' });
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await user.click(screen.getByRole('button', { name: 'Delete reports' }));
    await user.click(await screen.findByRole('button', { name: 'Delete account' }));
    await screen.findByText('No service accounts registered.');

    await act(async () => { resolveRefresh(Response.json(accounts)); });
    expect(screen.queryByRole('button', { name: 'Delete reports' })).not.toBeInTheDocument();
  });

  it('shows a loading status, then the list error', async () => {
    let fail!: (reason: unknown) => void;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockReturnValue(new Promise<Response>((_resolve, reject) => { fail = reject; })));
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    const loading = screen.getByRole('status');
    expect(loading.tagName).toBe('OUTPUT');
    expect(loading).toHaveTextContent('Loading service accounts…');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeDisabled();
    await act(async () => { fail(new Error('Network down')); });
    expect(screen.getByRole('alert')).toHaveTextContent('Network down');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByText('No service accounts registered.')).not.toBeInTheDocument();
  });

  it('uses a generic message when the list fails with a non-Error', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockRejectedValue('offline'));
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to load service accounts.');
  });

  it('opens the create form, refreshes after saving, and can cancel', async () => {
    const accounts: { sa_name: string }[] = [];
    const api = vi.fn<typeof fetch>().mockImplementation(async (_url, options) => {
      if (options?.method === 'POST') {
        accounts.push({ sa_name: 'reports' });
        return Response.json({ sa_name: 'reports' }, { status: 201 });
      }
      return Response.json(accounts);
    });
    vi.stubGlobal('fetch', api);
    const user = userEvent.setup();
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    await screen.findByText('No service accounts registered.');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Service account username')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Create account' }));
    await user.type(screen.getByLabelText('Service account username'), 'reports');
    await user.type(screen.getByLabelText('Service account password'), 'fixture-password');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByRole('button', { name: 'Delete reports' })).toBeVisible();
    expect(screen.queryByLabelText('Service account username')).not.toBeInTheDocument();
    expect(api.mock.calls.filter(([, init]) => (init?.method ?? 'GET') === 'GET')).toHaveLength(2);
  });

  it('refuses to open the delete dialog when schedules cannot be checked', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async url =>
      url === accountsPath ? Response.json([{ sa_name: 'reports' }]) : new Response(null, { status: 500 })));
    const user = userEvent.setup();
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Delete reports' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Unable to check which schedules use this account.');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete reports' })).toBeEnabled();
  });

  it.each([
    ['the server detail', Response.json({ detail: 'The agent could not process the service account request.' }, { status: 500 }), 'The agent could not process the service account request.'],
    ['a generic message', 'offline', 'Unable to delete the service account.'],
  ])('shows %s in the dialog when deletion fails and clears it on cancel', async (_label, failure, message) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (options?.method === 'DELETE') {
        if (typeof failure === 'string') throw failure;
        return failure;
      }
      if (url === '/api/workflows') return Response.json([]);
      return Response.json([{ sa_name: 'reports' }]);
    }));
    const user = userEvent.setup();
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Delete reports' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete account' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent(message);
    expect(screen.getAllByRole('alert')).toHaveLength(1);

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete reports' })).toBeVisible();
  });

  it('keeps the delete dialog open while the deletion is in flight', async () => {
    let finish!: (response: Response) => void;
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url, options) => {
      if (options?.method === 'DELETE') return new Promise<Response>(resolve => { finish = resolve; });
      if (url === '/api/workflows') return Response.json([]);
      return Response.json([{ sa_name: 'reports' }]);
    }));
    const user = userEvent.setup();
    render(<MemoryRouter><ServiceAccountsPage /></MemoryRouter>);

    await user.click(await screen.findByRole('button', { name: 'Delete reports' }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Delete account' }));
    expect(within(dialog).getByRole('button', { name: 'Deleting…' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await act(async () => { finish(Response.json({ sa_name: 'reports' })); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('No service accounts registered.')).toBeVisible();
  });
});

