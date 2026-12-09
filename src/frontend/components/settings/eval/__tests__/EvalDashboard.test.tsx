import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EvalDashboard } from '../EvalDashboard';
import type { EvalDashboardState } from '../../../../hooks/useEvalDashboard';
import type { EvalRow } from '../eval-types';

const dashState = vi.hoisted(() => ({ current: null as unknown }));
const presence = vi.hoisted(() => ({ hasCases: true }));

vi.mock('../../../../hooks/useEvalDashboard', () => ({
  useEvalDashboard: () => dashState.current,
}));
vi.mock('../../../../hooks/useDatasetPresence', () => ({
  useDatasetPresence: () => presence,
}));
vi.mock('../EvalControls', () => ({
  EvalControls: (p: { onTrigger: (f: boolean) => void; forceMode: boolean; onForceModeChange: (v: boolean) => void; hasDataset: boolean; isRunning: boolean }) => (
    <div data-testid="controls" data-force={String(p.forceMode)} data-dataset={String(p.hasDataset)} data-running={String(p.isRunning)}>
      <button type="button" onClick={() => p.onTrigger(p.forceMode)}>Trigger</button>
      <button type="button" onClick={() => p.onForceModeChange(!p.forceMode)}>ToggleForce</button>
    </div>
  ),
}));
vi.mock('../MetricTrendsSection', () => ({
  MetricTrendsSection: () => <div data-testid="trends" />,
}));
vi.mock('../EvalRunsTable', () => ({
  EvalRunsTable: (p: { runs: unknown[]; onViewReport: (r: EvalRow) => void }) => (
    <div data-testid="runs">
      {p.runs.length} runs
      <button type="button" onClick={() => p.onViewReport({ eval_score: 0.5 })}>OpenReport</button>
    </div>
  ),
}));
vi.mock('../FullReportModal', () => ({
  FullReportModal: (p: { result: EvalRow; onClose: () => void }) => (
    <div data-testid="report">
      score {p.result.eval_score}
      <button type="button" onClick={p.onClose}>CloseReport</button>
    </div>
  ),
}));

function makeState(over: Partial<EvalDashboardState> = {}): EvalDashboardState {
  return {
    evalState: {
      status: 'unknown', message: '', score: null, pass: 0, fail: 0, error: 0,
      configHash: '', lastChecked: null, createdAt: null,
    },
    isRunning: false,
    result: null,
    history: null,
    trends: null,
    triggerState: { status: 'idle', message: '' },
    triggeredAt: null,
    hasTriggered: false,
    isCached: false,
    trigger: vi.fn(async () => {}),
    authRequired: [],
    clearAuthRequired: vi.fn(),
    ...over,
  };
}

function withEval(status: string, extra: Partial<EvalDashboardState> = {}) {
  const s = makeState(extra);
  return { ...s, evalState: { ...s.evalState, status: status as EvalDashboardState['evalState']['status'], score: 0.9, pass: 3, fail: 1 } };
}

const fetchMock = vi.fn();
let openSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  openSpy = vi.fn();
  vi.stubGlobal('open', openSpy);
  presence.hasCases = true;
  dashState.current = makeState();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const server = { name: 'github', connect_url: '/mcp/github/connect' };

describe('EvalDashboard', () => {
  it('shows the empty-history message when idle with no data', () => {
    render(<EvalDashboard />);
    expect(screen.getByText(/No evaluation history yet/)).toBeInTheDocument();
    expect(screen.queryByTestId('trends')).not.toBeInTheDocument();
    expect(screen.queryByTestId('runs')).not.toBeInTheDocument();
    expect(screen.getByTestId('controls')).toHaveAttribute('data-dataset', 'true');
  });

  it.each(['no_dataset', 'error', 'failed'])('hides the empty-history message for status %s', (status) => {
    dashState.current = withEval(status);
    render(<EvalDashboard />);
    expect(screen.queryByText(/No evaluation history yet/)).not.toBeInTheDocument();
  });

  it('hides the empty-history message when running or with a result', () => {
    dashState.current = makeState({ isRunning: true });
    const { unmount } = render(<EvalDashboard />);
    expect(screen.queryByText(/No evaluation history yet/)).not.toBeInTheDocument();
    unmount();
    dashState.current = makeState({ result: { eval_score: 1 } });
    render(<EvalDashboard />);
    expect(screen.queryByText(/No evaluation history yet/)).not.toBeInTheDocument();
  });

  it('passes trigger and force mode through to controls', async () => {
    const user = userEvent.setup();
    const state = makeState();
    dashState.current = state;
    presence.hasCases = false;
    render(<EvalDashboard />);
    expect(screen.getByTestId('controls')).toHaveAttribute('data-dataset', 'false');
    await user.click(screen.getByText('ToggleForce'));
    expect(screen.getByTestId('controls')).toHaveAttribute('data-force', 'true');
    await user.click(screen.getByText('Trigger'));
    expect(state.trigger).toHaveBeenCalledWith(true);
  });

  it('renders trends, history and opens/closes the full report', async () => {
    const user = userEvent.setup();
    dashState.current = withEval('completed', {
      trends: { metrics: {}, overall: [] },
      history: { runs: [{ eval_score: 1, pass: 1, fail: 0, error: 0, config_hash: 'a', created_at: 'x', completed_at: 'x' }], total: 1 },
    });
    render(<EvalDashboard />);
    expect(screen.getByTestId('trends')).toBeInTheDocument();
    expect(screen.getByTestId('runs')).toHaveTextContent('1 runs');
    expect(screen.queryByText(/No evaluation history yet/)).not.toBeInTheDocument();
    expect(screen.getByText('90%')).toBeInTheDocument();
    await user.click(screen.getByText('OpenReport'));
    expect(screen.getByTestId('report')).toHaveTextContent('score 0.5');
    await user.click(screen.getByText('CloseReport'));
    expect(screen.queryByTestId('report')).not.toBeInTheDocument();
  });

  it('does not render the runs table for an empty history', () => {
    dashState.current = makeState({ history: { runs: [], total: 0 } });
    render(<EvalDashboard />);
    expect(screen.queryByTestId('runs')).not.toBeInTheDocument();
  });

  it('shows the status bar as running when the eval is live', () => {
    dashState.current = withEval('in_progress');
    render(<EvalDashboard />);
    expect(screen.getByText('Evaluating…')).toBeInTheDocument();
  });

  it('shows running after triggering while status is still unknown', () => {
    dashState.current = makeState({ hasTriggered: true });
    render(<EvalDashboard />);
    expect(screen.getByText('Evaluating…')).toBeInTheDocument();
  });

  it('does not show running after a trigger error', () => {
    dashState.current = makeState({ hasTriggered: true, triggerState: { status: 'error', message: 'x' } });
    render(<EvalDashboard />);
    expect(screen.queryByText('Evaluating…')).not.toBeInTheDocument();
  });

  describe('MCP authentication', () => {
    it('lists servers needing auth and dismisses', async () => {
      const user = userEvent.setup();
      const state = makeState({ authRequired: [server] });
      dashState.current = state;
      render(<EvalDashboard />);
      expect(screen.getByText(/Authentication required to run eval/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Authenticate Github' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Dismiss' }));
      expect(state.clearAuthRequired).toHaveBeenCalled();
    });

    it('rejects unsafe connect URLs without fetching', async () => {
      const user = userEvent.setup();
      dashState.current = makeState({ authRequired: [{ name: 'evil', connect_url: 'https://evil.com/x' }] });
      render(<EvalDashboard />);
      await user.click(screen.getByRole('button', { name: 'Authenticate Evil' }));
      expect(screen.getByText('Invalid connect URL from server.')).toBeInTheDocument();
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('opens the authorize popup for an https authorize_url', async () => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue({ status: 200, json: async () => ({ authorize_url: 'https://auth.example.com/x' }) });
      dashState.current = makeState({ authRequired: [server] });
      render(<EvalDashboard />);
      await user.click(screen.getByRole('button', { name: 'Authenticate Github' }));
      await waitFor(() => expect(openSpy).toHaveBeenCalledWith(
        'https://auth.example.com/x', 'mcp-connect-github', 'width=600,height=700,noopener',
      ));
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toContain('/api/proxy/agent/mcp/github/connect');
      expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
      expect(screen.queryByText(/error|denied/i)).not.toBeInTheDocument();
    });

    it.each([
      ['http://auth.example.com/x'],
      ['not a url'],
    ])('does not open a popup for unsafe authorize_url %s', async (authorize_url) => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue({ status: 200, json: async () => ({ authorize_url }) });
      dashState.current = makeState({ authRequired: [server] });
      render(<EvalDashboard />);
      await user.click(screen.getByRole('button', { name: 'Authenticate Github' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(openSpy).not.toHaveBeenCalled();
    });

    it.each([
      [403, 'Access denied — you may not have permission to connect this service.'],
      [503, 'MCP server unavailable — try again shortly.'],
      [418, 'Network error — check your connection.'],
    ])('shows the mapped error for status %i', async (status, msg) => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue({ status, json: async () => ({ detail: 'nope' }) });
      dashState.current = makeState({ authRequired: [server] });
      render(<EvalDashboard />);
      await user.click(screen.getByRole('button', { name: 'Authenticate Github' }));
      expect(await screen.findByText(msg)).toBeInTheDocument();
    });

    it('falls back to status message on JSON parse errors', async () => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue({ status: 502, json: async () => { throw new Error('bad'); } });
      dashState.current = makeState({ authRequired: [server] });
      render(<EvalDashboard />);
      await user.click(screen.getByRole('button', { name: 'Authenticate Github' }));
      expect(await screen.findByText(/Could not reach the MCP server/)).toBeInTheDocument();
    });

    it('shows a network error when fetch rejects', async () => {
      const user = userEvent.setup();
      fetchMock.mockRejectedValue(new Error('offline'));
      dashState.current = makeState({ authRequired: [server] });
      render(<EvalDashboard />);
      await user.click(screen.getByRole('button', { name: 'Authenticate Github' }));
      expect(await screen.findByText('Network error — could not reach the server.')).toBeInTheDocument();
    });
  });
});
