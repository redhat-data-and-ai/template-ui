import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { EvalState } from '../hooks/useEvalStatus';
import { EvalPanel } from './EvalPanel';

const refresh = vi.fn();
let evalState: EvalState;

vi.mock('../hooks/useEvalStatus', () => ({
  useEvalStatus: () => ({ state: evalState, refresh }),
}));

function makeState(overrides: Partial<EvalState> = {}): EvalState {
  return {
    status: 'unknown',
    message: '',
    score: null,
    pass: 0,
    fail: 0,
    error: 0,
    configHash: '',
    lastChecked: null,
    createdAt: null,
    ...overrides,
  };
}

function res(status: number, body?: unknown, jsonRejects = false): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: jsonRejects ? () => Promise.reject(new Error('bad json')) : () => Promise.resolve(body ?? {}),
  } as Response;
}

const evaluateBtn = () => screen.getByRole('button', { name: /Evaluate/ });

describe('EvalPanel', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let openSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    evalState = makeState();
    refresh.mockReset();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('status badge', () => {
    it.each([
      ['not_started', 'Queued'],
      ['in_progress', 'Running'],
      ['failed', 'Failed'],
    ] as const)('shows %s as "%s"', (status, label) => {
      evalState = makeState({ status });
      render(<EvalPanel />);
      expect(screen.getByText(label)).toBeInTheDocument();
    });

    it('shows no badge, no force button and no report link for unknown status', () => {
      render(<EvalPanel />);
      expect(screen.queryByText(/Queued|Running|Failed|Done/)).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Force re-evaluate' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'View report' })).not.toBeInTheDocument();
      expect(evaluateBtn()).toBeEnabled();
    });

    it('shows score and pass/fail counts when completed', () => {
      evalState = makeState({ status: 'completed', score: 0.876, pass: 7, fail: 1 });
      render(<EvalPanel />);
      expect(screen.getByText(/88% —/)).toHaveTextContent('88% — 7✓ 1✗');
    });

    it('shows "Done" when completed without a score', () => {
      evalState = makeState({ status: 'completed', pass: 2, fail: 0 });
      render(<EvalPanel />);
      expect(screen.getByText(/Done —/)).toHaveTextContent('Done — 2✓ 0✗');
    });

    it('disables Evaluate while an eval is running', () => {
      evalState = makeState({ status: 'in_progress' });
      render(<EvalPanel />);
      expect(evaluateBtn()).toBeDisabled();
    });
  });

  describe('report modal', () => {
    it('opens with score, counts and config hash, then closes', async () => {
      const user = userEvent.setup();
      evalState = makeState({ status: 'completed', score: 0.5, pass: 3, fail: 2, error: 1, configHash: 'abc123' });
      render(<EvalPanel />);
      await user.click(screen.getByRole('button', { name: 'View report' }));
      const dialog = await screen.findByRole('dialog', { name: 'Eval report' });
      expect(dialog).toHaveTextContent('Eval Report');
      expect(dialog).toHaveTextContent('Score: 50%');
      expect(dialog).toHaveTextContent(/Pass: 3\s+Fail: 2\s+Error: 1/);
      expect(dialog).toHaveTextContent('Config hash: abc123');

      await user.click(screen.getByRole('button', { name: /close/i }));
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    });

    it('shows placeholders when score and hash are missing', async () => {
      const user = userEvent.setup();
      evalState = makeState({ status: 'completed' });
      render(<EvalPanel />);
      await user.click(screen.getByRole('button', { name: 'View report' }));
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Score: —');
      expect(dialog).toHaveTextContent('Config hash: —');
    });
  });

  describe('triggering', () => {
    it('posts to the trigger endpoint and refreshes on success', async () => {
      const user = userEvent.setup();
      let resolve!: (r: Response) => void;
      fetchMock.mockImplementation(() => new Promise<Response>((r) => { resolve = r; }));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      expect(fetchMock).toHaveBeenCalledWith('/api/proxy/agent/evals/trigger', {
        method: 'POST',
        credentials: 'same-origin',
      });
      expect(evaluateBtn()).toBeDisabled();

      resolve(res(200));
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(evaluateBtn()).toBeEnabled());
    });

    it('force re-evaluates via the force-trigger endpoint', async () => {
      const user = userEvent.setup();
      evalState = makeState({ status: 'completed', score: 1 });
      fetchMock.mockResolvedValue(res(200));
      render(<EvalPanel />);
      await user.click(screen.getByRole('button', { name: 'Force re-evaluate' }));
      expect(fetchMock).toHaveBeenCalledWith('/api/proxy/agent/evals/force-trigger', expect.anything());
      await waitFor(() => expect(refresh).toHaveBeenCalled());
    });

    it('uses the detail message from an error response', async () => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue(res(400, { detail: 'No dataset configured' }));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      expect(await screen.findByText('No dataset configured')).toBeInTheDocument();
      expect(refresh).not.toHaveBeenCalled();
    });

    it.each([
      [429, 'Too many requests — wait a moment and try again.'],
      [502, 'Could not reach the eval runner — check your deployment.'],
      [500, 'Trigger failed (500) — check the agent logs.'],
    ])('maps status %i to a friendly message', async (status, message) => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue(res(status, undefined, true));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      expect(await screen.findByText(message)).toBeInTheDocument();
    });

    it('clears a previous error when retrying', async () => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValueOnce(res(500)).mockResolvedValueOnce(res(200));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      expect(await screen.findByText(/Trigger failed \(500\)/)).toBeInTheDocument();
      await user.click(evaluateBtn());
      await waitFor(() => expect(screen.queryByText(/Trigger failed/)).not.toBeInTheDocument());
      expect(refresh).toHaveBeenCalled();
    });

    it('treats a 403 without auth_required as a normal error', async () => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue(res(403, undefined, true));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      expect(await screen.findByText('Trigger failed (403) — check the agent logs.')).toBeInTheDocument();
    });

    it('treats a 403 with an empty auth_required list as a normal error', async () => {
      const user = userEvent.setup();
      fetchMock.mockResolvedValue(res(403, { auth_required: [] }));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      expect(await screen.findByText(/Trigger failed \(403\)/)).toBeInTheDocument();
      expect(screen.queryByText(/Connect required services/)).not.toBeInTheDocument();
    });

    it('shows a connection error when fetch rejects', async () => {
      const user = userEvent.setup();
      fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      expect(
        await screen.findByText('Could not reach the eval service — check your connection.'),
      ).toBeInTheDocument();
      expect(evaluateBtn()).toBeEnabled();
    });
  });

  describe('MCP auth required', () => {
    async function showAuth(body: unknown) {
      const user = userEvent.setup();
      fetchMock.mockResolvedValueOnce(res(403, body));
      render(<EvalPanel />);
      await user.click(evaluateBtn());
      await screen.findByText('Connect required services before running eval:');
      return user;
    }

    it('lists servers from top-level auth_required with capitalised names', async () => {
      await showAuth({
        auth_required: [
          { name: 'github', connect_url: '/mcp/github/connect' },
          { name: 'jira', connect_url: '/mcp/jira/connect' },
        ],
      });
      expect(screen.getByRole('button', { name: 'Connect Github' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Connect Jira' })).toBeInTheDocument();
      expect(screen.getByText('After connecting, click Evaluate again.')).toBeInTheDocument();
      expect(refresh).not.toHaveBeenCalled();
      expect(screen.queryByText(/Trigger failed/)).not.toBeInTheDocument();
    });

    it('reads auth_required from detail and opens the authorize popup', async () => {
      const user = await showAuth({ detail: { auth_required: [{ name: 'github', connect_url: '/mcp/github/connect' }] } });
      fetchMock.mockResolvedValueOnce(res(200, { authorize_url: 'https://auth.example.com/authorize?x=1' }));
      await user.click(screen.getByRole('button', { name: 'Connect Github' }));
      expect(fetchMock).toHaveBeenLastCalledWith('/api/proxy/agent/mcp/github/connect', {
        method: 'POST',
        credentials: 'same-origin',
      });
      await waitFor(() =>
        expect(openSpy).toHaveBeenCalledWith(
          'https://auth.example.com/authorize?x=1',
          'mcp-connect-github',
          'width=600,height=700,noopener',
        ),
      );
    });

    it('does not open non-https or invalid authorize URLs', async () => {
      const user = await showAuth({ auth_required: [{ name: 'github', connect_url: '/mcp/github/connect' }] });
      fetchMock.mockResolvedValueOnce(res(200, { authorize_url: 'http://insecure.example.com' }));
      await user.click(screen.getByRole('button', { name: 'Connect Github' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      fetchMock.mockResolvedValueOnce(res(200, { authorize_url: 'not a url' }));
      await user.click(screen.getByRole('button', { name: 'Connect Github' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      // let the promise chains settle
      await new Promise((r) => setTimeout(r, 0));
      expect(openSpy).not.toHaveBeenCalled();
      expect(screen.queryByText(/No authorization URL/)).not.toBeInTheDocument();
    });

    it('rejects unsafe connect URLs without calling fetch', async () => {
      const user = await showAuth({
        auth_required: [
          { name: 'evil', connect_url: 'https://evil.example.com/x' },
          { name: 'dots', connect_url: '/mcp/../admin' },
        ],
      });
      await user.click(screen.getByRole('button', { name: 'Connect Evil' }));
      // the shared error message renders under each server
      expect(screen.getAllByText('Invalid connect URL from server.')).toHaveLength(2);

      await user.click(screen.getByRole('button', { name: 'Connect Dots' }));
      expect(screen.getAllByText('Invalid connect URL from server.')).toHaveLength(2);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('shows an error when no authorize URL is returned', async () => {
      const user = await showAuth({ auth_required: [{ name: 'github', connect_url: '/mcp/github/connect' }] });
      fetchMock.mockResolvedValueOnce(res(200, {}));
      await user.click(screen.getByRole('button', { name: 'Connect Github' }));
      expect(
        await screen.findByText('No authorization URL returned — check the MCP server config.'),
      ).toBeInTheDocument();
      expect(openSpy).not.toHaveBeenCalled();
    });

    it('shows an error when the connect request fails', async () => {
      const user = await showAuth({ auth_required: [{ name: 'github', connect_url: '/mcp/github/connect' }] });
      fetchMock.mockRejectedValueOnce(new Error('down'));
      await user.click(screen.getByRole('button', { name: 'Connect Github' }));
      expect(
        await screen.findByText('Could not reach the MCP server — check your connection.'),
      ).toBeInTheDocument();
    });
  });
});
