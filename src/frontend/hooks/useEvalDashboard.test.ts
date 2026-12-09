import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { evalTriggerDoneMessage } from '../components/settings/eval/eval-utils';
import { useEvalDashboard } from './useEvalDashboard';
import type { EvalState, EvalStatusValue } from './useEvalStatus';

// Hook overrides: when `ctl.status` is set, useEvalStatus/History/Trends are
// replaced with controllable stubs; otherwise the real hooks run.
const ctl = vi.hoisted(() => ({
  status: null as string | null,
  refresh: vi.fn(),
  refetchHistory: vi.fn(() => Promise.resolve()),
  refetchTrends: vi.fn(() => Promise.resolve()),
}));

vi.mock('./useEvalStatus', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useEvalStatus')>();
  return {
    ...actual,
    useEvalStatus: () =>
      ctl.status === null
        ? actual.useEvalStatus()
        : { state: makeState(ctl.status as EvalStatusValue), refresh: ctl.refresh },
  };
});
vi.mock('./useEvalHistory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useEvalHistory')>();
  return {
    ...actual,
    useEvalHistory: (limit?: number) =>
      ctl.status === null
        ? actual.useEvalHistory(limit)
        : { data: null, loading: false, error: null, refetch: ctl.refetchHistory },
  };
});
vi.mock('./useEvalTrends', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./useEvalTrends')>();
  return {
    ...actual,
    useEvalTrends: (limit?: number) =>
      ctl.status === null
        ? actual.useEvalTrends(limit)
        : { data: null, loading: false, error: null, refetch: ctl.refetchTrends },
  };
});

function makeState(status: EvalStatusValue): EvalState {
  return {
    status,
    message: '',
    score: null,
    pass: 0,
    fail: 0,
    error: 0,
    configHash: '',
    lastChecked: null,
    createdAt: null,
  };
}

const CACHE_MESSAGE = evalTriggerDoneMessage({ cached: true });

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
  } as Response);
}

describe('useEvalDashboard — cache-hit message', () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo) => {
        const url = String(input);
        if (url.includes('/evals/trigger')) {
          return jsonResponse({
            cached: true,
            eval_status: 'completed',
            eval_score: 1,
            pass: 2,
            fail: 0,
            error: 0,
          });
        }
        if (url.includes('/evals/status')) {
          return jsonResponse({
            eval_status: 'completed',
            eval_score: 1,
            pass: 2,
            fail: 0,
            error: 0,
          });
        }
        if (url.includes('/evals/history')) {
          return jsonResponse({ runs: [], total: 0 });
        }
        if (url.includes('/evals/trends')) {
          return jsonResponse({ metrics: {}, overall: [] });
        }
        if (url.includes('/evals/results')) {
          return jsonResponse({
            eval_status: 'completed',
            eval_score: 1,
            pass: 2,
            fail: 0,
          });
        }
        return jsonResponse({}, 404);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not poll /evals/status until Evaluate is clicked', async () => {
    renderHook(() => useEvalDashboard());

    await act(async () => {
      await Promise.resolve();
    });

    const statusCalls = vi.mocked(fetch).mock.calls.filter((call) =>
      String(call[0]).includes('/evals/status'),
    );
    expect(statusCalls).toHaveLength(0);
  });

  it('keeps the cache-hit message after trigger 200 under React Strict Mode', async () => {
    const { result } = renderHook(() => useEvalDashboard(), {
      reactStrictMode: true,
    });

    await act(async () => {
      await result.current.trigger(false);
    });

    await waitFor(() => {
      expect(result.current.triggerState.message).toBe(CACHE_MESSAGE);
      expect(result.current.triggerState.status).toBe('success');
      expect(result.current.isCached).toBe(true);
    });
  });
});

describe('useEvalDashboard — trigger and status transitions (stubbed hooks)', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  function respondTrigger(body: unknown, status = 200) {
    fetchMock.mockImplementation((input: RequestInfo) => {
      const url = String(input);
      if (url.includes('trigger')) return jsonResponse(body, status);
      if (url.includes('/evals/results')) return jsonResponse({ eval_status: 'completed', eval_score: 0.9 });
      return jsonResponse({}, 404);
    });
  }

  function setup(initial: EvalStatusValue = 'unknown') {
    ctl.status = initial;
    const hook = renderHook(() => useEvalDashboard());
    const setStatus = (s: EvalStatusValue) => {
      ctl.status = s;
      hook.rerender();
    };
    return { ...hook, setStatus };
  }

  beforeEach(() => {
    sessionStorage.clear();
    ctl.refresh.mockReset();
    ctl.refetchHistory.mockClear();
    ctl.refetchTrends.mockClear();
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    ctl.status = null;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('starts idle, not running, and reads hasTriggered from sessionStorage', () => {
    sessionStorage.setItem('evalHasTriggered', '1');
    const { result } = setup('unknown');
    expect(result.current.hasTriggered).toBe(true);
    // hasTriggered + unknown status + no error => considered running
    expect(result.current.isRunning).toBe(true);
    expect(result.current.triggerState).toEqual({ status: 'idle', message: '' });
    expect(result.current.result).toBeNull();
  });

  it('isRunning is true when status is in_progress', () => {
    const { result } = setup('in_progress');
    expect(result.current.isRunning).toBe(true);
  });

  it('posts to /trigger (non-force) and reports queued run, refreshing status', async () => {
    respondTrigger({ eval_status: 'in_progress' });
    const { result } = setup('unknown');

    await act(async () => {
      await result.current.trigger(false);
    });

    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/proxy/agent/evals/trigger');
    expect(init).toMatchObject({ method: 'POST', body: '{}' });
    expect(result.current.triggerState).toEqual({
      status: 'success',
      message: 'Eval queued — running in background.',
    });
    expect(result.current.hasTriggered).toBe(true);
    expect(result.current.isCached).toBe(false);
    expect(result.current.triggeredAt).not.toBeNull();
    expect(sessionStorage.getItem('evalHasTriggered')).toBe('1');
    expect(ctl.refresh).toHaveBeenCalledTimes(1);
  });

  it('posts to /force-trigger when force is true', async () => {
    respondTrigger({ eval_status: 'in_progress' });
    const { result } = setup('unknown');
    await act(async () => {
      await result.current.trigger(true);
    });
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/proxy/agent/evals/force-trigger');
  });

  it('reports "already running" when backend says in_progress with a message', async () => {
    respondTrigger({ detail: { eval_status: 'in_progress', message: 'busy' } });
    const { result } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.triggerState.message).toBe('Eval already running — check back shortly.');
    expect(ctl.refresh).toHaveBeenCalledTimes(1);
  });

  it('cache hit via detail payload sets the result and refetches history/trends', async () => {
    respondTrigger({ detail: { cached: true, eval_status: 'completed', eval_score: 0.5 } });
    const { result } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.isCached).toBe(true);
    expect(result.current.triggeredAt).toBeNull();
    expect(result.current.result).toMatchObject({ eval_score: 0.5 });
    expect(ctl.refetchHistory).toHaveBeenCalled();
    expect(ctl.refetchTrends).toHaveBeenCalled();
    expect(ctl.refresh).toHaveBeenCalled();
  });

  it('after the 2s timer, clears the queued message if status is already terminal (completed)', async () => {
    vi.useFakeTimers();
    respondTrigger({ eval_status: 'in_progress' });
    const { result } = setup('completed');
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.triggerState.message).toBe('Eval queued — running in background.');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.triggerState).toEqual({
      status: 'success',
      message: 'Eval completed. Showing latest result.',
    });
    expect(result.current.triggeredAt).toBeNull();
  });

  it('after the 2s timer, clears to empty message for failed terminal status', async () => {
    vi.useFakeTimers();
    respondTrigger({ eval_status: 'in_progress' });
    const { result } = setup('failed');
    await act(async () => {
      await result.current.trigger(false);
    });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.triggerState).toEqual({ status: 'success', message: '' });
  });

  it('after the 2s timer, keeps the queued message when status is not terminal', async () => {
    vi.useFakeTimers();
    respondTrigger({ eval_status: 'in_progress' });
    const { result } = setup('in_progress');
    await act(async () => {
      await result.current.trigger(false);
    });
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(result.current.triggerState.message).toBe('Eval queued — running in background.');
  });

  it('a second trigger replaces the pending timer, and unmount clears it', async () => {
    vi.useFakeTimers();
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    respondTrigger({ eval_status: 'in_progress' });
    const { result, unmount } = setup('in_progress');
    await act(async () => {
      await result.current.trigger(false);
    });
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(clearSpy).toHaveBeenCalled();
    const before = clearSpy.mock.calls.length;
    unmount();
    expect(clearSpy.mock.calls.length).toBeGreaterThan(before);
    // timer firing after unmount must be a no-op (no throw)
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    clearSpy.mockRestore();
  });

  it.each([
    [429, {}, 'Too many requests — wait a moment and try again.'],
    [503, {}, 'Eval service unavailable — try again shortly.'],
    [502, {}, 'Could not reach the eval runner — check your deployment.'],
    [500, { message: 'top-level msg' }, 'top-level msg'],
    [500, { detail: { message: 'nested msg' } }, 'nested msg'],
    [400, { detail: 'string detail' }, 'string detail'],
    [418, {}, 'Trigger failed (418) — check the agent logs.'],
    [403, { detail: 'forbidden' }, 'forbidden'],
  ])('maps HTTP %i error to a message', async (status, body, message) => {
    respondTrigger(body, status);
    const { result } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.triggerState).toEqual({ status: 'error', message });
    // error state stops the "running" spinner even with hasTriggered + unknown
    expect(result.current.isRunning).toBe(false);
  });

  it('reports a network error when fetch rejects', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    const { result } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.triggerState).toEqual({
      status: 'error',
      message: 'Network error — could not reach the eval service.',
    });
  });

  it.each([
    ['top-level', { auth_required: [{ name: 'gh', connect_url: '/c/gh' }] }],
    ['nested in detail', { detail: { auth_required: [{ name: 'gh', connect_url: '/c/gh' }] } }],
  ])('403 with auth_required (%s) exposes the list and resets to idle', async (_label, body) => {
    respondTrigger(body, 403);
    const { result } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.authRequired).toEqual([{ name: 'gh', connect_url: '/c/gh' }]);
    expect(result.current.triggerState).toEqual({ status: 'idle', message: '' });

    act(() => result.current.clearAuthRequired());
    expect(result.current.authRequired).toEqual([]);
  });

  it('removes a server from authRequired on a same-origin mcp_oauth_done message only', async () => {
    respondTrigger(
      {
        auth_required: [
          { name: 'gh', connect_url: '/c/gh' },
          { name: 'jira', connect_url: '/c/jira' },
        ],
      },
      403,
    );
    const { result, unmount } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });

    const post = (data: unknown, origin = window.location.origin) =>
      act(() => {
        window.dispatchEvent(new MessageEvent('message', { data, origin }));
      });

    post({ type: 'mcp_oauth_done', mcp_name: 'gh' }, 'https://evil.example');
    post({ type: 'other', mcp_name: 'gh' });
    post(null);
    post({ type: 'mcp_oauth_done' });
    expect(result.current.authRequired).toHaveLength(2);

    post({ type: 'mcp_oauth_done', mcp_name: 'gh' });
    expect(result.current.authRequired).toEqual([{ name: 'jira', connect_url: '/c/jira' }]);
    unmount();
  });

  it('a later successful trigger clears a stale auth prompt', async () => {
    respondTrigger({ auth_required: [{ name: 'gh', connect_url: '/c/gh' }] }, 403);
    const { result } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.authRequired).toHaveLength(1);
    respondTrigger({ eval_status: 'in_progress' });
    await act(async () => {
      await result.current.trigger(false);
    });
    expect(result.current.authRequired).toEqual([]);
  });

  it('when a running eval completes, fetches results, history and trends and shows completion', async () => {
    respondTrigger({ eval_status: 'in_progress' });
    const { result, setStatus } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    setStatus('in_progress');
    setStatus('completed');

    await waitFor(() => {
      expect(result.current.result).toMatchObject({ eval_status: 'completed', eval_score: 0.9 });
    });
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/evals/results'))).toBe(true);
    expect(ctl.refetchHistory).toHaveBeenCalled();
    expect(ctl.refetchTrends).toHaveBeenCalled();
    expect(result.current.triggerState).toEqual({
      status: 'success',
      message: 'Eval completed. Showing latest result.',
    });
  });

  it('ignores a non-ok /evals/results response and a rejected one', async () => {
    fetchMock.mockImplementation(() => jsonResponse({}, 500));
    const { result, setStatus } = setup('in_progress');
    setStatus('completed');
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(result.current.result).toBeNull();

    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('boom'));
    setStatus('in_progress');
    setStatus('completed');
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(result.current.result).toBeNull();
  });

  it('fast-fail from unknown to error clears the trigger message to empty success', () => {
    const { result, setStatus } = setup('unknown');
    setStatus('error');
    expect(result.current.triggerState).toEqual({ status: 'success', message: '' });
  });

  it('does not refetch or change message when moving from a terminal to another terminal status', () => {
    const { result, setStatus } = setup('failed');
    setStatus('no_dataset');
    expect(ctl.refetchHistory).not.toHaveBeenCalled();
    expect(result.current.triggerState).toEqual({ status: 'idle', message: '' });
  });

  it('releases the loading button when status flips not_started -> completed during an in-flight trigger', async () => {
    let resolveFetch: (r: Response) => void = () => {};
    fetchMock.mockImplementation((input: RequestInfo) =>
      String(input).includes('trigger')
        ? new Promise<Response>((r) => {
            resolveFetch = r;
          })
        : jsonResponse({ eval_status: 'completed' }),
    );
    const { result, setStatus } = setup('not_started');
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.trigger(false);
    });
    expect(result.current.triggerState.status).toBe('loading');
    setStatus('completed');
    expect(result.current.triggerState).toEqual({
      status: 'success',
      message: 'Eval completed. Showing latest result.',
    });
    expect(result.current.triggeredAt).toBeNull();
    await act(async () => {
      resolveFetch({ ok: true, status: 200, json: () => Promise.resolve({ eval_status: 'in_progress' }) } as Response);
      await pending;
    });
  });

  it('keeps loading when status is already completed (cache hit pending) and only no-ops loading effect', () => {
    fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    const { result } = setup('completed');
    act(() => {
      void result.current.trigger(false);
    });
    expect(result.current.triggerState.status).toBe('loading');
  });

  it('cache-hit trigger suppresses the generic completion message on status change', async () => {
    respondTrigger({ cached: true, eval_status: 'completed' });
    const { result, setStatus } = setup('unknown');
    await act(async () => {
      await result.current.trigger(false);
    });
    setStatus('completed');
    expect(result.current.triggerState.message).toBe(CACHE_MESSAGE);
  });

  it('ignores trigger responses that resolve after unmount', async () => {
    let resolveFetch: (r: Response) => void = () => {};
    fetchMock.mockImplementation(
      () => new Promise<Response>((r) => {
        resolveFetch = r;
      }),
    );
    const { result, unmount } = setup('unknown');
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.trigger(false);
    });
    unmount();
    resolveFetch({ ok: false, status: 500, json: () => Promise.resolve({}) } as Response);
    await expect(pending).resolves.toBeUndefined();
    expect(ctl.refresh).not.toHaveBeenCalled();
  });
});
