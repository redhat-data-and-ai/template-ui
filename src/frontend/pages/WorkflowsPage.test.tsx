import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { WorkflowsPage } from './WorkflowsPage';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('updates a running execution while its schedule card is open', async () => {
  vi.useFakeTimers();
  const fetchRuns = vi.fn()
    .mockReturnValueOnce(Response.json([{
      run_id: 'report-run',
      status: '1',
      start_time: '2026-12-07T19:42:08Z',
    }]))
    .mockReturnValueOnce(Response.json([{
      run_id: 'report-run',
      status: '2',
      start_time: '2026-12-07T19:42:08Z',
      close_time: '2026-12-07T19:42:09Z',
    }]));
  vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (url === '/api/workflows/report/runs') return fetchRuns();
    if (url === '/api/workflows') {
      return Response.json([{ id: 'report-id', name: 'report', status: 'active' }]);
    }
    return Response.json({ used: 1, limit: 2, remaining: 1, can_create: true });
  }));

  await act(async () => { render(<MemoryRouter><WorkflowsPage /></MemoryRouter>); });
  const schedule = screen.getByRole('button', { name: 'report schedule, active' });
  await act(async () => { fireEvent.click(schedule); });
  expect(within(screen.getByRole('table')).getByText('Running')).toBeVisible();

  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(within(screen.getByRole('table')).getByText('Completed')).toBeVisible();

  fireEvent.click(schedule);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(fetchRuns).toHaveBeenCalledTimes(2);
});

it('handles a missing last run and acknowledges pause on the first click', async () => {
  let finishPause: (response: Response) => void = () => {};
  const pause = new Promise<Response>(resolve => { finishPause = resolve; });
  let status = 'active';
  const api = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (url === '/api/workflows/report/pause') {
      await pause;
      status = 'paused';
      return Response.json({ status: 'success' });
    }
    if (url === '/api/workflows') {
      return Response.json([{
        id: 'report-id',
        name: 'report',
        status,
        cron: '0 9 * * MON',
        next_run: '2026-12-14 14:00:00+00:00',
        last_run: 'never',
      }]);
    }
    return Response.json({ used: 1, limit: 2, remaining: 1, can_create: true });
  });
  vi.stubGlobal('fetch', api);
  render(<MemoryRouter><WorkflowsPage /></MemoryRouter>);

  const pauseButton = await screen.findByRole('button', { name: 'Pause' });
  expect(screen.getByText('Last: Never')).toBeVisible();
  const nextRun = new Date('2026-12-14T14:00:00Z');
  expect(screen.getByText(`Next: ${nextRun.toLocaleString()}`)).toBeVisible();
  expect(pauseButton).not.toHaveFocus();

  fireEvent.click(pauseButton);
  expect(screen.getByRole('status')).toHaveTextContent('Pausing schedule…');
  expect(pauseButton).toBeDisabled();
  expect(api.mock.calls.filter(([url]) => url === '/api/workflows/report/pause')).toHaveLength(1);

  finishPause(Response.json({}));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeEnabled());
});

it.each([
  { action: 'Pause', nextAction: 'Resume', previous: 'active', next: 'paused' },
  { action: 'Resume', nextAction: 'Pause', previous: 'paused', next: 'active' },
])('keeps the acknowledged $action state when the schedule list briefly lags', async ({ action, nextAction, previous, next }) => {
  let listedStatus = previous;
  const actionPath = `/api/workflows/report/${action.toLowerCase()}`;
  const api = vi.fn<typeof fetch>().mockImplementation(async (url) => {
    if (url === actionPath) return Response.json({ status: 'success' });
    if (url === '/api/workflows') {
      return Response.json([{ id: 'report-id', name: 'report', status: listedStatus }]);
    }
    return Response.json({ used: 1, limit: 2, remaining: 1, can_create: true });
  });
  vi.stubGlobal('fetch', api);
  render(<MemoryRouter><WorkflowsPage /></MemoryRouter>);

  const actionButton = await screen.findByRole('button', { name: action });
  await act(async () => { fireEvent.click(actionButton); });

  expect(screen.getByRole('button', { name: nextAction })).toBeEnabled();
  expect(screen.getByRole('button', { name: `report schedule, ${next}` })).toBeVisible();
  expect(api.mock.calls.filter(([url]) => url === actionPath)).toHaveLength(1);
  expect(api.mock.calls.filter(([url]) => url === '/api/workflows')).toHaveLength(2);

  const refresh = screen.getByRole('button', { name: 'Refresh' });
  listedStatus = next;
  await act(async () => { fireEvent.click(refresh); });
  listedStatus = previous;
  await act(async () => { fireEvent.click(refresh); });
  expect(screen.getByRole('button', { name: action })).toBeEnabled();
});
