import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkflowsPage } from './WorkflowsPage';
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
  type WorkflowDetail,
  type WorkflowRun,
  type WorkflowSummary,
} from '../services/workflows-api';
import { listServiceAccounts, registerServiceAccount } from '../services/service-accounts-api';

vi.mock('../services/workflows-api', () => ({
  listWorkflows: vi.fn(),
  getWorkflow: vi.fn(),
  getWorkflowQuota: vi.fn(),
  createWorkflow: vi.fn(),
  updateWorkflow: vi.fn(),
  triggerWorkflow: vi.fn(),
  pauseWorkflow: vi.fn(),
  resumeWorkflow: vi.fn(),
  deleteWorkflow: vi.fn(),
  listWorkflowRuns: vi.fn(),
}));

vi.mock('../services/service-accounts-api', () => ({
  listServiceAccounts: vi.fn(),
  registerServiceAccount: vi.fn(),
  rotateServiceAccount: vi.fn(),
}));

const showModal = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal');

const quota = { used: 1, limit: 2, remaining: 1, can_create: true };
const report: WorkflowSummary = { id: 'report-id', name: 'report', status: 'active', cron: '0 9 * * MON' };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function ago(ms: number): string {
  return new Date(Date.now() - ms).toISOString();
}

function run(run_id: string, status: string, start_time: string, close_time?: string): WorkflowRun {
  return { run_id, workflow_id: 'report-id', status, start_time, close_time };
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/workflows']}>
      <Routes>
        <Route path="/workflows" element={<WorkflowsPage />} />
        <Route path="/" element={<p>Home page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

async function openCreateForm() {
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Create Schedule' }));
  const dialog = screen.getByRole('dialog', { name: 'Create Schedule' });
  await waitFor(() => expect(within(dialog).getByRole('combobox', { name: /Service Account/ })).toBeEnabled());
  return dialog;
}

function fillRequired(dialog: HTMLElement, account = 'reports') {
  fireEvent.change(within(dialog).getByLabelText(/Schedule Name/), { target: { value: 'weekly' } });
  fireEvent.change(within(dialog).getByLabelText(/Prompt/), { target: { value: 'Summarize' } });
  // Select weekly frequency so cron becomes "0 9 * * MON"
  const freqSelect = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
  fireEvent.change(freqSelect, { target: { value: 'weekly' } });
  fireEvent.change(within(dialog).getByRole('combobox', { name: /Service Account/ }), { target: { value: account } });
}

function acceptConsent(dialog: HTMLElement) {
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /I accept responsibility/ }));
  fireEvent.click(within(dialog).getByRole('checkbox', { name: /Auto-approve tool calls/ }));
}

function submitForm(dialog: HTMLElement) {
  fireEvent.submit(dialog.querySelector('form')!);
}

async function renderCard() {
  renderPage();
  return screen.findByRole('button', { name: 'report schedule, active' });
}

async function openEdit() {
  renderPage();
  await screen.findByRole('button', { name: 'report schedule, active' });
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
}

function openAccountForm() {
  fireEvent.click(screen.getByRole('button', { name: 'Create new' }));
  return screen.getByRole('dialog', { name: 'Create service account' });
}

async function registerAccount(username: string) {
  const accountDialog = openAccountForm();
  fireEvent.change(within(accountDialog).getByLabelText('Service account username'), { target: { value: username } });
  fireEvent.change(within(accountDialog).getByLabelText('Service account password'), { target: { value: 'secret' } });
  fireEvent.click(within(accountDialog).getByRole('button', { name: 'Create account' }));
  return screen.findByRole('dialog', { name: 'Create Schedule' });
}

function optionNames(form: HTMLElement) {
  const saSelect = within(form).getByRole('combobox', { name: /Service Account/ });
  return within(saSelect).getAllByRole('option').map(option => option.textContent);
}

beforeEach(() => {
  if (!showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.open = true; },
    });
  }
  vi.mocked(listWorkflows).mockResolvedValue([report]);
  vi.mocked(getWorkflowQuota).mockResolvedValue(quota);
  vi.mocked(listWorkflowRuns).mockResolvedValue([]);
  vi.mocked(listServiceAccounts).mockResolvedValue(['reports']);
  vi.mocked(triggerWorkflow).mockResolvedValue();
  vi.mocked(pauseWorkflow).mockResolvedValue();
  vi.mocked(resumeWorkflow).mockResolvedValue();
  vi.mocked(deleteWorkflow).mockResolvedValue();
  vi.mocked(createWorkflow).mockResolvedValue({ id: 'new-id', status: 'active' });
  vi.mocked(updateWorkflow).mockResolvedValue();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  if (!showModal) Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
  window.APP_DATA.userRole = null;
  delete window.APP_DATA.serviceAccountDisclaimer;
});

describe('schedule list', () => {
  it('summarises each schedule card', async () => {
    vi.mocked(listWorkflows).mockResolvedValue([
      { id: 'a', name: 'hourly', status: 'active', next_run: 'not scheduled', last_run: ago(5 * 60_000) },
      { id: 'b', name: 'nightly', status: 'paused', last_run: ago(3 * 3_600_000) },
      { id: 'c', name: 'weekly', status: 'paused', next_run: 'not a date', last_run: ago(2 * 86_400_000) },
      { id: 'd', name: 'fresh', status: 'paused', last_run: ago(10_000) },
    ]);
    renderPage();

    const hourly = await screen.findByRole('button', { name: 'hourly schedule, active' });
    expect(hourly).toHaveTextContent('Next: Not scheduled');
    expect(hourly).toHaveTextContent('Last: 5m ago');
    expect(hourly).not.toHaveTextContent('Schedule:');
    const nightly = screen.getByRole('button', { name: 'nightly schedule, paused' });
    expect(nightly).toHaveTextContent('PAUSED');
    expect(nightly).toHaveTextContent('Next: —');
    expect(nightly).toHaveTextContent('Last: 3h ago');
    expect(screen.getByRole('button', { name: 'weekly schedule, paused' })).toHaveTextContent('Last: 2d ago');
    expect(screen.getByRole('button', { name: 'fresh schedule, paused' })).toHaveTextContent('Last: just now');
    expect(screen.getAllByRole('button', { name: 'Resume' })).toHaveLength(3);
    expect(screen.getByText('1/2 schedules')).toBeVisible();
    expect(screen.queryByRole('link', { name: 'Service Accounts' })).not.toBeInTheDocument();
  });

  it('only updates the schedule whose status changed', async () => {
    vi.mocked(listWorkflows).mockResolvedValue([
      { id: 'a', name: 'first', status: 'active' },
      { id: 'b', name: 'second', status: 'active' },
    ]);
    renderPage();
    const first = await screen.findByRole('button', { name: 'first schedule, active' });
    const pause = within(first.parentElement!).getByRole('button', { name: 'Pause' });

    fireEvent.click(pause);

    expect(await screen.findByRole('button', { name: 'first schedule, paused' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'second schedule, active' })).toBeVisible();
    expect(pauseWorkflow).toHaveBeenCalledWith('first');
  });

  it('shows the empty state and opens the create form from it', async () => {
    vi.mocked(listWorkflows).mockResolvedValue([]);
    vi.mocked(getWorkflowQuota).mockResolvedValue({ used: 0, limit: 0, remaining: 0, can_create: true });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Create your first schedule' }));

    expect(screen.getByRole('dialog', { name: 'Create Schedule' })).toHaveAttribute('open');
    expect(screen.queryByText(/schedules$/)).not.toBeInTheDocument();
  });

  it('blocks creation at the schedule limit', async () => {
    vi.mocked(listWorkflows).mockResolvedValue([]);
    vi.mocked(getWorkflowQuota).mockResolvedValue({ used: 2, limit: 2, remaining: 0, can_create: false });
    renderPage();

    const firstSchedule = await screen.findByRole('button', { name: 'Create your first schedule' });
    expect(firstSchedule).toBeDisabled();
    const create = screen.getByRole('button', { name: 'Create Schedule' });
    expect(create).toBeDisabled();
    expect(create).toHaveAttribute('title', 'Schedule limit reached (2/2). Delete an existing schedule to create a new one.');
    expect(screen.getByText(/Schedule limit reached \(2\/2\)/, { selector: 'div' })).toBeVisible();
    expect(screen.getByText('2/2 schedules')).toHaveClass('text-destructive');
  });

  it.each([
    { failure: new Error('Service unavailable'), message: 'Service unavailable' },
    { failure: 'offline', message: 'Failed to load schedules' },
  ])('reports a failed load: $message', async ({ failure, message }) => {
    vi.mocked(listWorkflows).mockRejectedValue(failure);
    renderPage();

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText('No schedules yet')).not.toBeInTheDocument();
  });

  it('ignores responses from superseded refreshes', async () => {
    const slowSuccess = deferred<WorkflowSummary[]>();
    const slowFailure = deferred<WorkflowSummary[]>();
    vi.mocked(listWorkflows)
      .mockReturnValueOnce(slowSuccess.promise)
      .mockReturnValueOnce(slowFailure.promise)
      .mockResolvedValueOnce([{ id: 'new', name: 'latest', status: 'active' }]);
    renderPage();
    const refresh = screen.getByRole('button', { name: 'Refresh' });
    fireEvent.click(refresh);
    fireEvent.click(refresh);

    expect(await screen.findByRole('button', { name: 'latest schedule, active' })).toBeVisible();
    await act(async () => {
      slowSuccess.resolve([{ id: 'old', name: 'stale', status: 'active' }]);
      slowFailure.reject(new Error('stale failure'));
    });

    expect(screen.queryByText('stale')).not.toBeInTheDocument();
    expect(screen.queryByText('stale failure')).not.toBeInTheDocument();
    expect(refresh.querySelector('svg')).not.toHaveClass('animate-spin');
  });

  it('links privileged users to service accounts and navigates back home', async () => {
    window.APP_DATA.userRole = 'admins';
    renderPage();

    expect(await screen.findByRole('link', { name: 'Service Accounts' })).toHaveAttribute('href', '/service-accounts');
    fireEvent.click(screen.getByRole('button', { name: 'Back to home' }));
    expect(screen.getByText('Home page')).toBeVisible();
  });

  it('refreshes the session token every four minutes', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    renderPage();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => { await vi.advanceTimersByTimeAsync(4 * 60 * 1000); });

    expect(fetchMock).toHaveBeenCalledWith('/auth/refresh', { credentials: 'include' });
  });
});

describe('schedule card', () => {
  it('shows notifications and run history for each status', async () => {
    const start = '2026-12-01T10:00:00Z';
    vi.mocked(listWorkflowRuns).mockResolvedValue([
      run('completed-run', 'COMPLETED', start, '2026-12-01T12:05:00Z'),
      run('failed-run', 'FAILED', start, '2026-12-01T10:01:30Z'),
      run('running-run', 'RUNNING', ago(30_000)),
      run('canceled-run', 'CANCELED', start, '2026-12-01T10:00:45Z'),
      run('terminated-run', 'TERMINATED', start, '2026-12-01T09:00:00Z'),
      run('timed-out-run', 'TIMED_OUT', start),
      run('timeout-run', 'timeout', 'not a date'),
      run('code-2', '2', start),
      run('code-3', '3', start),
      run('code-1', '1', start),
      run('code-4', '4', start),
      run('code-5', '5', start),
      run('a-very-long-run-identifier-0001', 'MYSTERY', start),
    ]);
    const card = await renderCard();

    fireEvent.click(card);

    const table = await screen.findByRole('table', { name: 'Past runs' });
    expect(card).toHaveAttribute('aria-expanded', 'true');
    expect(card).toHaveTextContent('2 failed');
    expect(screen.getByRole('heading', { name: 'Past Runs 13' })).toBeVisible();
    const notifications = within(screen.getByRole('heading', { name: 'Recent Notifications' }).closest('section')!);
    const items = notifications.getAllByRole('listitem');
    expect(items).toHaveLength(5);
    expect(items[0]).toHaveTextContent('Workflow completed successfully');
    expect(items[1]).toHaveTextContent('Workflow failed');
    expect(items[2]).toHaveTextContent('Workflow is running...just now');
    expect(items[3]).toHaveTextContent('Workflow was canceled');
    expect(items[4]).toHaveTextContent('Status: Terminated');

    const rows = within(table).getAllByRole('row').slice(1).map(row => within(row).getAllByRole('cell').map(cell => cell.textContent));
    const startText = new Date(start).toLocaleString();
    expect(rows).toEqual([
      ['Completed', 'completed-run', startText, '2h 5m'],
      ['Failed', 'failed-run', startText, '1m 30s'],
      ['Running', 'running-run', expect.any(String), 'In progress'],
      ['Canceled', 'canceled-run', startText, '45s'],
      ['Terminated', 'terminated-run', startText, '—'],
      ['Timed Out', 'timed-out-run', startText, '—'],
      ['Timed Out', 'timeout-run', '—', '—'],
      ['Completed', 'code-2', startText, '—'],
      ['Failed', 'code-3', startText, '—'],
      ['Running', 'code-1', startText, 'In progress'],
      ['Canceled', 'code-4', startText, '—'],
      ['Terminated', 'code-5', startText, '—'],
      ['MYSTERY', 'a-very-long-run-iden…', startText, '—'],
    ]);
    expect(within(table).getByText('a-very-long-run-iden…')).toHaveAttribute('title', 'a-very-long-run-identifier-0001');
    expect(within(table).getAllByText('Completed', { selector: 'span' })[0]).toHaveClass('text-green-400');
    expect(within(table).getAllByText('Running', { selector: 'span' })[0]).toHaveClass('text-blue-400');
    expect(within(table).getAllByText('Failed', { selector: 'span' })[0]).toHaveClass('text-red-400');
  });

  it('shows the empty history when runs cannot be loaded', async () => {
    vi.mocked(listWorkflowRuns).mockRejectedValue(new Error('down'));
    const card = await renderCard();

    fireEvent.click(card);

    expect(await screen.findByText('No runs yet. Choose Run now to start one.')).toBeVisible();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('keeps the last runs when a background refresh fails', async () => {
    vi.useFakeTimers();
    vi.mocked(listWorkflowRuns)
      .mockResolvedValueOnce([run('kept-run', 'COMPLETED', '2026-12-01T10:00:00Z')])
      .mockRejectedValueOnce(new Error('blip'));
    renderPage();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    fireEvent.click(screen.getByRole('button', { name: 'report schedule, active' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByText('kept-run')).toBeVisible();

    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });

    expect(listWorkflowRuns).toHaveBeenCalledTimes(2);
    expect(screen.getByText('kept-run')).toBeVisible();
  });

  it.each([
    { outcome: 'resolve' },
    { outcome: 'reject' },
  ])('discards a run request that settles ($outcome) after collapsing', async ({ outcome }) => {
    const pending = deferred<WorkflowRun[]>();
    vi.mocked(listWorkflowRuns).mockReturnValueOnce(pending.promise);
    const card = await renderCard();
    fireEvent.click(card);
    expect(screen.getByText('Loading runs…')).toBeVisible();

    fireEvent.click(card);
    await act(async () => {
      if (outcome === 'resolve') pending.resolve([run('late-run', 'COMPLETED', '2026-12-01T10:00:00Z')]);
      else pending.reject(new Error('late'));
    });
    fireEvent.click(card);

    expect(await screen.findByText('No runs yet. Choose Run now to start one.')).toBeVisible();
    expect(screen.queryByText('late-run')).not.toBeInTheDocument();
  });

  it('requests a run and confirms it', async () => {
    const card = await renderCard();
    const actions = screen.getByRole('group', { name: 'Schedule actions' });

    fireEvent.click(within(actions).getByRole('button', { name: 'Run now' }));

    expect(screen.getByRole('status')).toHaveTextContent('Requesting run…');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Run requested.'));
    expect(triggerWorkflow).toHaveBeenCalledWith('report');
    expect(listWorkflows).toHaveBeenCalledTimes(2);
    expect(card).toBeVisible();
  });

  it.each([
    { failure: new Error('Trigger rejected'), message: 'Trigger rejected' },
    { failure: 'nope', message: 'Action failed' },
  ])('shows a failed action: $message', async ({ failure, message }) => {
    vi.mocked(triggerWorkflow).mockRejectedValue(failure);
    await renderCard();

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));

    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    expect(screen.getByRole('button', { name: 'Run now' })).toBeEnabled();
    expect(listWorkflows).toHaveBeenCalledTimes(1);
  });

  it('deletes only after confirmation', async () => {
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    await renderCard();
    const remove = screen.getByRole('button', { name: 'Delete' });

    fireEvent.click(remove);
    expect(deleteWorkflow).not.toHaveBeenCalled();

    fireEvent.click(remove);
    expect(screen.getByRole('status')).toHaveTextContent('Deleting schedule…');
    await waitFor(() => expect(screen.getByRole('status')).toBeEmptyDOMElement());
    expect(confirm).toHaveBeenCalledWith('Delete this schedule?');
    expect(deleteWorkflow).toHaveBeenCalledWith('report');
    expect(listWorkflows).toHaveBeenCalledTimes(2);
  });
});

describe('edit schedule', () => {
  const detail: WorkflowDetail = {
    id: 'report-id',
    name: 'report',
    prompt: 'Write the report',
    description: 'Weekly report',
    cron: '0 9 * * *',
    service_account: 'reports',
    timeout_minutes: 45,
    retries: 2,
    auto_approve: true,
    paused: false,
    notification: {
      on_success: false,
      on_failure: true,
      on_timeout: false,
      on_approval: true,
      channels: ['email'],
      email_recipients: 'team@acme.com',
    },
  };

  it('saves changes to an existing schedule', async () => {
    const pendingDetail = deferred<WorkflowDetail>();
    vi.mocked(getWorkflow).mockReturnValue(pendingDetail.promise);
    const save = deferred<void>();
    vi.mocked(updateWorkflow).mockReturnValue(save.promise);
    await openEdit();
    expect(screen.getByText('Loading schedule...')).toBeVisible();
    pendingDetail.resolve(detail);

    const dialog = await screen.findByRole('dialog', { name: 'Edit Schedule: report' });
    expect(getWorkflow).toHaveBeenCalledWith('report');
    expect(within(dialog).getByText('Update the schedule, prompt, or notification settings.')).toBeVisible();
    expect(within(dialog).getByLabelText(/Schedule Name/)).toBeDisabled();
    expect(within(dialog).queryByRole('checkbox', { name: /I accept responsibility/ })).not.toBeInTheDocument();
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: /Service Account/ })).toHaveValue('reports'));

    // Change hour from 9 (default) to 8 → cron becomes "0 8 * * *"
    fireEvent.change(within(dialog).getByLabelText(/Hour/), { target: { value: '8' } });
    fireEvent.blur(within(dialog).getByLabelText(/Hour/));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Notifications' }));
    expect(within(dialog).getByLabelText('In-App Notifications')).not.toBeChecked();
    expect(within(dialog).getByLabelText(/Recipients/)).toHaveValue('team@acme.com');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect(await within(dialog).findByRole('button', { name: 'Saving...' })).toBeDisabled();
    expect(updateWorkflow).toHaveBeenCalledWith('report', {
      prompt: 'Write the report',
      cron: '0 8 * * *',
      description: 'Weekly report',
      service_account: 'reports',
      timeout_minutes: 45,
      retries: 2,
      notification: {
        on_success: false,
        on_failure: true,
        on_timeout: false,
        on_approval: true,
        channels: ['email'],
        email_recipients: 'team@acme.com',
      },
    });
    save.resolve();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(listWorkflows).toHaveBeenCalledTimes(2);
  });

  it.each([
    { cron: '*/15 * * * *', freq: 'interval', label: 'interval' },
    { cron: '30 * * * *', freq: 'hourly', label: 'hourly' },
    { cron: '0 9 15 1,7 *', freq: 'monthly', label: 'monthly with specific months' },
    { cron: '0 9 * * 1-5', freq: 'weekly', label: 'weekly with day range' },
  ])('opens the edit form with a $label cron expression', async ({ cron, freq }) => {
    vi.mocked(getWorkflow).mockResolvedValue({ ...detail, cron });
    await openEdit();
    const dialog = await screen.findByRole('dialog', { name: 'Edit Schedule: report' });
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: /Service Account/ })).toHaveValue('reports'));
    const freqSelect = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    expect(freqSelect.value).toBe(freq);
  });

  it('preserves an unrecognised cron on edit without changing it', async () => {
    const save = deferred<void>();
    vi.mocked(updateWorkflow).mockReturnValue(save.promise);
    vi.mocked(getWorkflow).mockResolvedValue({ ...detail, cron: '0 */2 * * *' });
    await openEdit();
    const dialog = await screen.findByRole('dialog', { name: 'Edit Schedule: report' });
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: /Service Account/ })).toHaveValue('reports'));

    const freqSelect = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    expect(freqSelect.value).toBe('custom');
    expect(freqSelect).toBeDisabled();
    expect(within(dialog).getByText(/cannot be edited with the visual builder/)).toBeVisible();

    fireEvent.change(within(dialog).getByLabelText(/Prompt/), { target: { value: 'Updated prompt' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect(updateWorkflow).toHaveBeenCalledWith('report', expect.objectContaining({
      cron: '0 */2 * * *',
      prompt: 'Updated prompt',
    }));
    save.resolve();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('treats a missing cron as custom on edit', async () => {
    const save = deferred<void>();
    vi.mocked(updateWorkflow).mockReturnValue(save.promise);
    vi.mocked(getWorkflow).mockResolvedValue({ ...detail, cron: null });
    await openEdit();
    const dialog = await screen.findByRole('dialog', { name: 'Edit Schedule: report' });
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: /Service Account/ })).toHaveValue('reports'));

    const freqSelect = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    expect(freqSelect.value).toBe('custom');
    expect(within(dialog).getByText(/cannot be edited with the visual builder/)).toBeVisible();

    fireEvent.change(within(dialog).getByLabelText(/Prompt/), { target: { value: 'New prompt' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect(updateWorkflow).toHaveBeenCalledWith('report', expect.objectContaining({
      cron: undefined,
      prompt: 'New prompt',
    }));
    save.resolve();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('reports a failed update with the default message', async () => {
    vi.mocked(getWorkflow).mockResolvedValue({ ...detail, cron: '0 9 * * MON', notification: undefined });
    vi.mocked(updateWorkflow).mockRejectedValue('server error');
    await openEdit();
    const dialog = await screen.findByRole('dialog', { name: 'Edit Schedule: report' });
    await waitFor(() => expect(within(dialog).getByRole('combobox', { name: /Service Account/ })).toHaveValue('reports'));

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save Changes' }));

    expect(await within(dialog).findByText('Failed to update schedule')).toBeVisible();
    expect(within(dialog).getByRole('button', { name: 'Save Changes' })).toBeEnabled();
  });

  it.each([
    { failure: new Error('Schedule missing'), message: 'Schedule missing', close: 'button' },
    { failure: 'gone', message: 'Failed to load schedule details', close: 'event' },
  ])('shows a load failure and closes ($message)', async ({ failure, message, close }) => {
    vi.mocked(getWorkflow).mockRejectedValue(failure);
    await openEdit();

    const dialog = await screen.findByRole('dialog', { name: 'Schedule load error' });
    expect(dialog).toHaveTextContent(message);
    if (close === 'button') fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    else fireEvent(dialog, new Event('close'));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('create schedule form', () => {
  it.each([
    { failure: new Error('SA backend down'), message: 'SA backend down' },
    { failure: 'nope', message: 'Unable to load service accounts.' },
  ])('reports service accounts that fail to load: $message', async ({ failure, message }) => {
    vi.mocked(listServiceAccounts).mockRejectedValue(failure);
    const dialog = await openCreateForm();

    expect(within(dialog).getByRole('alert')).toHaveTextContent(message);
    expect(within(dialog).queryByText('Create a service account to use with this schedule.')).not.toBeInTheDocument();
  });

  it('prompts to create a service account when none exist', async () => {
    vi.mocked(listServiceAccounts).mockResolvedValue([]);
    const dialog = await openCreateForm();

    expect(within(dialog).getByText('Create a service account to use with this schedule.')).toBeVisible();
    expect(within(dialog).getByRole('option', { name: 'Select a service account' })).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Create new' })).not.toBeInTheDocument();
  });

  it.each([
    { outcome: 'resolve' },
    { outcome: 'reject' },
  ])('ignores service accounts that $outcome after closing', async ({ outcome }) => {
    const accounts = deferred<string[]>();
    vi.mocked(listServiceAccounts).mockReturnValue(accounts.promise);
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Create Schedule' }));
    const dialog = screen.getByRole('dialog', { name: 'Create Schedule' });
    expect(within(dialog).getByRole('option', { name: 'Loading accounts…' })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await act(async () => {
      if (outcome === 'resolve') accounts.resolve(['reports']);
      else accounts.reject(new Error('late'));
    });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('closes when the dialog is dismissed', async () => {
    const dialog = await openCreateForm();

    fireEvent(dialog, new Event('close'));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('validates the form before creating', async () => {
    const dialog = await openCreateForm();
    const showError = (message: string) => within(dialog).getByText(message);

    submitForm(dialog);
    expect(showError('Name and prompt are required.')).toBeVisible();

    fillRequired(dialog, '');
    submitForm(dialog);
    expect(showError('Select a registered service account.')).toBeVisible();

    fillRequired(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced Settings' }));
    fireEvent.change(within(dialog).getByLabelText('Retries'), { target: { value: '0' } });
    submitForm(dialog);
    expect(showError('At least 1 retry is required.')).toBeVisible();

    fireEvent.change(within(dialog).getByLabelText('Retries'), { target: { value: '' } });
    expect(within(dialog).getByLabelText('Retries')).toHaveValue(3);
    submitForm(dialog);
    expect(showError('Both consent and auto-approve must be accepted to create a schedule.')).toBeVisible();
    const submit = within(dialog).getByRole('button', { name: 'Create Schedule' });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute('title', 'Accept both consent and auto-approve to create a schedule');

    const autoApprove = within(dialog).getByRole('checkbox', { name: /Auto-approve tool calls/ });
    expect(autoApprove).toBeDisabled();
    expect(autoApprove).toHaveAccessibleDescription(/HITL/);
    acceptConsent(dialog);
    expect(submit).toBeEnabled();
    expect(submit).not.toHaveAttribute('title');

    fireEvent.click(within(dialog).getByRole('button', { name: 'Notifications' }));
    fireEvent.click(within(dialog).getByLabelText('Email'));
    submitForm(dialog);
    expect(showError('At least one email recipient is required when email notifications are enabled.')).toBeVisible();

    const recipients = within(dialog).getByLabelText(/Recipients/);
    fireEvent.change(recipients, { target: { value: 'bad, a..b@acme.com, ok@acme.com' } });
    expect(recipients).toHaveClass('border-destructive');
    expect(within(dialog).getByText('One or more email addresses are invalid')).toBeVisible();
    submitForm(dialog);
    expect(showError('Invalid email address: bad, a..b@acme.com')).toBeVisible();
    expect(createWorkflow).not.toHaveBeenCalled();
  });

  it('creates a schedule with custom settings', async () => {
    const created = deferred<{ id: string; status: string }>();
    vi.mocked(createWorkflow).mockReturnValue(created.promise);
    const dialog = await openCreateForm();
    expect(within(dialog).getByText(/Schedule your agent to run on a recurring schedule/)).toBeVisible();
    fillRequired(dialog);
    fireEvent.change(within(dialog).getByLabelText('Description'), { target: { value: 'Weekly summary' } });
    acceptConsent(dialog);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced Settings' }));
    fireEvent.change(within(dialog).getByLabelText('Timeout (minutes)'), { target: { value: '90' } });
    fireEvent.change(within(dialog).getByLabelText('Retries'), { target: { value: '5' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Advanced Settings' }));
    expect(within(dialog).queryByLabelText('Retries')).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText('Description'), { target: { value: 'Weekly summary' } });

    fireEvent.click(within(dialog).getByRole('button', { name: 'Notifications' }));
    fireEvent.click(within(dialog).getByLabelText('Success'));
    fireEvent.click(within(dialog).getByLabelText('Failure'));
    fireEvent.click(within(dialog).getByLabelText('Timeout'));
    fireEvent.click(within(dialog).getByLabelText('Approval needed'));
    fireEvent.click(within(dialog).getByLabelText('In-App Notifications'));
    fireEvent.click(within(dialog).getByLabelText('Email'));
    const recipients = within(dialog).getByLabelText(/Recipients/);
    fireEvent.change(recipients, { target: { value: '"a..b"@acme.com, team@acme.com' } });
    expect(recipients).not.toHaveClass('border-destructive');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Notifications' }));
    expect(within(dialog).queryByLabelText('Email')).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Schedule' }));

    expect(await within(dialog).findByRole('button', { name: 'Creating...' })).toBeDisabled();
    expect(createWorkflow).toHaveBeenCalledWith({
      name: 'weekly',
      prompt: 'Summarize',
      cron: '0 9 * * MON',
      service_account: 'reports',
      description: 'Weekly summary',
      timeout_minutes: 90,
      retries: 5,
      notification: {
        on_success: false,
        on_failure: false,
        on_timeout: false,
        on_approval: true,
        channels: ['email'],
        email_recipients: '"a..b"@acme.com, team@acme.com',
      },
      auto_approve: true,
      consent_accepted: true,
    });
    created.resolve({ id: 'new-id', status: 'active' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(listWorkflows).toHaveBeenCalledTimes(2);
  });

  it.each([
    { failure: new Error('Name taken'), message: 'Name taken' },
    { failure: 'boom', message: 'Failed to create schedule' },
  ])('reports a failed create: $message', async ({ failure, message }) => {
    vi.mocked(createWorkflow).mockRejectedValue(failure);
    const dialog = await openCreateForm();
    fillRequired(dialog);
    acceptConsent(dialog);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Schedule' }));

    expect(await within(dialog).findByText(message)).toBeVisible();
    expect(createWorkflow).toHaveBeenCalledWith(expect.objectContaining({
      description: undefined,
      timeout_minutes: 30,
      retries: 3,
      notification: {
        on_success: true,
        on_failure: true,
        on_timeout: true,
        on_approval: false,
        channels: ['in_app'],
        email_recipients: undefined,
      },
    }));
  });

  it('creates service accounts without losing the draft', async () => {
    window.APP_DATA.userRole = 'builders';
    vi.mocked(listServiceAccounts).mockResolvedValue(['beta', 'Zeta']);
    vi.mocked(registerServiceAccount).mockResolvedValueOnce('alpha').mockResolvedValueOnce('beta');
    const dialog = await openCreateForm();
    fireEvent.change(within(dialog).getByLabelText(/Schedule Name/), { target: { value: 'draft' } });

    fireEvent.click(within(openAccountForm()).getByRole('button', { name: 'Cancel' }));
    expect(screen.getByLabelText(/Schedule Name/)).toHaveValue('draft');

    fireEvent(openAccountForm(), new Event('close'));
    expect(screen.getByRole('dialog', { name: 'Create Schedule' })).toBeVisible();

    let form = await registerAccount('alpha');
    expect(optionNames(form)).toEqual(['Select a service account', 'Zeta', 'alpha', 'beta']);
    expect(within(form).getByRole('combobox', { name: /Service Account/ })).toHaveValue('alpha');
    expect(within(form).getByLabelText(/Schedule Name/)).toHaveValue('draft');

    form = await registerAccount('beta');
    expect(optionNames(form)).toEqual(['Select a service account', 'Zeta', 'alpha', 'beta']);
    expect(within(form).getByRole('combobox', { name: /Service Account/ })).toHaveValue('beta');
  });
  it('keeps the service account dialog at its usual width without a disclaimer', async () => {
    window.APP_DATA.userRole = 'builders';
    await openCreateForm();
    const accountDialog = openAccountForm();

    expect(accountDialog).toHaveClass('max-w-lg');
    expect(within(accountDialog).queryByTestId('service-account-disclaimer')).toBeNull();
  });

  it('shows the configured disclaimer and lets the service account dialog grow with it', async () => {
    window.APP_DATA.userRole = 'builders';
    window.APP_DATA.serviceAccountDisclaimer = 'Use a dedicated account.';
    await openCreateForm();
    const accountDialog = openAccountForm();

    expect(within(accountDialog).getByTestId('service-account-disclaimer')).toHaveTextContent('Use a dedicated account.');
    expect(accountDialog).toHaveClass('w-fit');
    expect(accountDialog).not.toHaveClass('max-w-lg');
  });

  it('creates a schedule with interval frequency', async () => {
    const created = deferred<{ id: string; status: string }>();
    vi.mocked(createWorkflow).mockReturnValue(created.promise);
    const dialog = await openCreateForm();

    fireEvent.change(within(dialog).getByLabelText(/Schedule Name/), { target: { value: 'interval-job' } });
    fireEvent.change(within(dialog).getByLabelText(/Prompt/), { target: { value: 'Run check' } });
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'interval' } });

    const intervalSelect = within(dialog).getByLabelText('Run every') as HTMLSelectElement;
    fireEvent.change(intervalSelect, { target: { value: '15' } });

    fireEvent.change(within(dialog).getByRole('combobox', { name: /Service Account/ }), { target: { value: 'reports' } });
    acceptConsent(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Schedule' }));

    expect(createWorkflow).toHaveBeenCalledWith(expect.objectContaining({
      cron: '*/15 * * * *',
    }));
    created.resolve({ id: 'int-id', status: 'active' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('creates a schedule with hourly frequency', async () => {
    const created = deferred<{ id: string; status: string }>();
    vi.mocked(createWorkflow).mockReturnValue(created.promise);
    const dialog = await openCreateForm();

    fireEvent.change(within(dialog).getByLabelText(/Schedule Name/), { target: { value: 'hourly-job' } });
    fireEvent.change(within(dialog).getByLabelText(/Prompt/), { target: { value: 'Hourly sync' } });
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'hourly' } });

    fireEvent.change(within(dialog).getByRole('combobox', { name: /Service Account/ }), { target: { value: 'reports' } });
    acceptConsent(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Schedule' }));

    expect(createWorkflow).toHaveBeenCalledWith(expect.objectContaining({
      cron: '0 * * * *',
    }));
    created.resolve({ id: 'hourly-id', status: 'active' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('toggles a day of week in the weekly form', async () => {
    const dialog = await openCreateForm();
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'weekly' } });

    const dowGroup = within(dialog).getByRole('group', { name: /Days of week/ });
    const monBtn = within(dowGroup).getByRole('button', { name: 'Mon' });
    expect(monBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(monBtn);
    expect(monBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(monBtn);
    expect(monBtn).toHaveAttribute('aria-pressed', 'true');
  });

  it('creates a monthly schedule with specific months and day', async () => {
    const created = deferred<{ id: string; status: string }>();
    vi.mocked(createWorkflow).mockReturnValue(created.promise);
    const dialog = await openCreateForm();

    fireEvent.change(within(dialog).getByLabelText(/Schedule Name/), { target: { value: 'monthly-report' } });
    fireEvent.change(within(dialog).getByLabelText(/Prompt/), { target: { value: 'Generate report' } });
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'monthly' } });

    const dom = within(dialog).getByLabelText('Day of month') as HTMLSelectElement;
    fireEvent.change(dom, { target: { value: '15' } });

    const monthGroup = within(dialog).getByRole('group', { name: /Months/ });
    fireEvent.click(within(monthGroup).getByRole('button', { name: 'Jan' }));
    fireEvent.click(within(monthGroup).getByRole('button', { name: 'Jul' }));

    fireEvent.change(within(dialog).getByRole('combobox', { name: /Service Account/ }), { target: { value: 'reports' } });
    acceptConsent(dialog);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create Schedule' }));

    expect(await within(dialog).findByRole('button', { name: 'Creating...' })).toBeDisabled();
    expect(createWorkflow).toHaveBeenCalledWith(expect.objectContaining({
      name: 'monthly-report',
      prompt: 'Generate report',
      cron: '0 9 15 1,7 *',
    }));
    created.resolve({ id: 'monthly-id', status: 'active' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('caps the day-of-month dropdown to 29 when only February is selected', async () => {
    const dialog = await openCreateForm();
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'monthly' } });

    const monthGroup = within(dialog).getByRole('group', { name: /Months/ });
    fireEvent.click(within(monthGroup).getByRole('button', { name: 'Feb' }));

    const dom = within(dialog).getByLabelText('Day of month') as HTMLSelectElement;
    const options = Array.from(dom.options).map(o => Number.parseInt(o.value, 10));
    expect(options.length).toBe(29);
    expect(options[options.length - 1]).toBe(29);
  });

  it('caps the day-of-month dropdown to 30 for a 30-day month', async () => {
    const dialog = await openCreateForm();
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'monthly' } });

    const monthGroup = within(dialog).getByRole('group', { name: /Months/ });
    fireEvent.click(within(monthGroup).getByRole('button', { name: 'Apr' }));

    const dom = within(dialog).getByLabelText('Day of month') as HTMLSelectElement;
    const options = Array.from(dom.options).map(o => Number.parseInt(o.value, 10));
    expect(options.length).toBe(30);
    expect(options[options.length - 1]).toBe(30);
  });

  it('shows all 31 days when no months are restricted', async () => {
    const dialog = await openCreateForm();
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'monthly' } });

    const dom = within(dialog).getByLabelText('Day of month') as HTMLSelectElement;
    const options = Array.from(dom.options).map(o => Number.parseInt(o.value, 10));
    expect(options.length).toBe(31);
  });

  it('uses a month preset and deselects a month chip', async () => {
    const dialog = await openCreateForm();
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'monthly' } });

    // Click Quarterly preset
    fireEvent.click(within(dialog).getByRole('button', { name: 'Quarterly' }));
    const monthGroup = within(dialog).getByRole('group', { name: /Months/ });
    expect(within(monthGroup).getByRole('button', { name: 'Jan' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(monthGroup).getByRole('button', { name: 'Feb' })).toHaveAttribute('aria-pressed', 'false');

    // Deselect Jan (removes from the list)
    fireEvent.click(within(monthGroup).getByRole('button', { name: 'Jan' }));
    expect(within(monthGroup).getByRole('button', { name: 'Jan' })).toHaveAttribute('aria-pressed', 'false');

    // Add Feb back
    fireEvent.click(within(monthGroup).getByRole('button', { name: 'Feb' }));
    expect(within(monthGroup).getByRole('button', { name: 'Feb' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('clamps the selected day when switching to a month with fewer days', async () => {
    const dialog = await openCreateForm();
    const freq = within(dialog).getByLabelText(/Frequency/) as HTMLSelectElement;
    fireEvent.change(freq, { target: { value: 'monthly' } });

    const dom = within(dialog).getByLabelText('Day of month') as HTMLSelectElement;
    fireEvent.change(dom, { target: { value: '31' } });
    expect(dom.value).toBe('31');

    const monthGroup = within(dialog).getByRole('group', { name: /Months/ });
    fireEvent.click(within(monthGroup).getByRole('button', { name: 'Apr' }));

    await waitFor(() => {
      expect(dom.value).toBe('30');
    });
  });
});
