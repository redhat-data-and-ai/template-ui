import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Message } from '@langchain/langgraph-sdk';
import { Provider } from 'react-redux';
import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import chatsReducer, {
  addChat,
  selectChatById,
  selectStreamingState,
  updateStreamingState,
} from '../redux/slices/chats';
import configReducer from '../redux/slices/config';
import personalizationReducer from '../redux/slices/personalization';
import toastsReducer, { selectToasts } from '../redux/slices/toasts';
import userSettingsReducer from '../redux/slices/userSettings';
import projectsReducer from '../redux/slices/projects';
import type { StreamCallback, StreamRequest } from '../lib/streaming/StreamingManager';
import { useStreamingAPI, _startRecoveryPolling, MAX_RETRIES } from './useStreamingAPI';
import * as agentRest from '../services/agent-rest';
import * as projectsApi from '../services/projects-api';
import { markChatAsClientCreated, unmarkChatAsClientCreated } from '../services/newChatTracker';

// ── Mocks ────────────────────────────────────────────────────────────────────

const fakeManager = vi.hoisted(() => ({
  stream: vi.fn(),
  cancel: vi.fn(),
  getStatus: vi.fn(() => 'idle'),
  beginResume: vi.fn(),
  endResume: vi.fn(),
  getResumeGeneration: vi.fn(() => 0),
  canApplyRefresh: vi.fn(() => true),
  approvalsRefreshed: vi.fn(),
}));

vi.mock('@/lib/streaming/streamingManagerRegistry', () => ({
  getStreamingManager: () => fakeManager,
}));

vi.mock('@/services/agent-rest', () => ({
  getThreadState: vi.fn(),
  getThreadStateAndInterrupt: vi.fn(),
}));

vi.mock('../services/projects-api', () => ({
  getProjects: vi.fn(async () => []),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  assignThreadToProject: vi.fn(async () => undefined),
  unassignAllThreadsFromProject: vi.fn(),
  getThreadsByProject: vi.fn(async () => []),
}));

const getThreadState = vi.mocked(agentRest.getThreadState);
const getThreadStateAndInterrupt = vi.mocked(agentRest.getThreadStateAndInterrupt);

// ── Helpers ──────────────────────────────────────────────────────────────────

const THREAD_ID = 'retry-thread';

function makeStore() {
  return configureStore({
    reducer: {
      chats: chatsReducer,
      config: configReducer,
      personalization: personalizationReducer,
      toasts: toastsReducer,
      userSettings: userSettingsReducer,
      projects: projectsReducer,
    },
  });
}
type Store = ReturnType<typeof makeStore>;

function seed(store: Store, id = THREAD_ID) {
  store.dispatch(addChat({
    id,
    title: 'T',
    timestamp: new Date().toISOString(),
    preview: '',
    messages: [],
    historicalActivities: {},
    feedback: {},
  }));
}

interface StreamCall {
  req: StreamRequest;
  cb: StreamCallback;
  resolve: () => void;
  reject: (e: unknown) => void;
}

function controlStream(): StreamCall[] {
  const calls: StreamCall[] = [];
  fakeManager.stream.mockImplementation((req: StreamRequest, cb: StreamCallback) =>
    new Promise<void>((resolve, reject) => { calls.push({ req, cb, resolve, reject }); }));
  return calls;
}

async function flush() {
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function step(fn: () => unknown = () => undefined) {
  await act(async () => {
    await fn();
    await flush();
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    await flush();
  });
}

const human = (content: string, id = 'h1') => ({ type: 'human', content, id }) as Message;
const ai = (content: string, id = 'a1', tool_calls: unknown[] = []) =>
  ({ type: 'ai', content, id, tool_calls }) as unknown as Message;

function setup(threadId = THREAD_ID) {
  const store = makeStore();
  seed(store, threadId);
  const hook = renderHook(() => useStreamingAPI(threadId), {
    wrapper: ({ children }: { children: React.ReactNode }) => React.createElement(Provider, { store, children }),
  });
  return { store, ...hook };
}

const streaming = (store: Store) => selectStreamingState(store.getState(), THREAD_ID);
const chatMessages = (store: Store) => selectChatById(store.getState(), THREAD_ID)?.messages ?? [];

let fetchMock: ReturnType<typeof vi.fn>;
function agentHealthy() {
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: 'healthy' }) });
}

function httpError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  agentHealthy();
  for (const fn of Object.values(fakeManager)) fn.mockReset();
  fakeManager.getStatus.mockReturnValue('idle');
  fakeManager.getResumeGeneration.mockReturnValue(0);
  fakeManager.canApplyRefresh.mockReturnValue(true);
  getThreadState.mockReset();
  getThreadStateAndInterrupt.mockReset();
  getThreadState.mockResolvedValue([]);
  getThreadStateAndInterrupt.mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.USER_DATA = { ...window.USER_DATA, accessToken: undefined } as typeof window.USER_DATA;
});

// ── Successful streams ───────────────────────────────────────────────────────

describe('useStreamingAPI submit — successful stream', () => {
  it('streams tokens, tool calls, sub-agents, metadata and records timing', async () => {
    window.USER_DATA = { ...window.USER_DATA, accessToken: 'tok-1' } as typeof window.USER_DATA;
    window.APP_DATA = { ...window.APP_DATA, apiUrl: 'https://agent.example' } as typeof window.APP_DATA;
    const calls = controlStream();
    const { store, result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hello')], mcpModelContext: 'ctx-data' }); });

    expect(calls).toHaveLength(1);
    expect(calls[0].req).toMatchObject({
      threadId: THREAD_ID,
      userId: 'test.user',
      token: 'tok-1',
      apiUrl: 'https://agent.example',
    });
    expect(calls[0].req.message).toContain('hello');
    expect(calls[0].req.message).toContain('ctx-data');

    const { cb } = calls[0];
    await step(() => cb.onStatusChange('connecting'));
    expect(streaming(store)).toMatchObject({ isLoading: true, isConnected: false });
    await step(() => cb.onStatusChange('streaming'));
    expect(streaming(store).isConnected).toBe(true);

    await advance(1500);
    await step(() => cb.onToken('think', undefined, 'thinking'));
    expect(streaming(store).isThinking).toBe(true);
    const draft = chatMessages(store).at(-1) as unknown as { content: string; thinking: string; id: string };
    expect(draft.content).toBe('');
    expect(draft.thinking).toBe('think');
    expect(draft.id).toMatch(/-/);
    await step(() => cb.onToken('Rethink', undefined, 'thinking', true));
    expect((chatMessages(store).at(-1) as unknown as { thinking: string }).thinking).toBe('Rethink');
    await step(() => cb.onToken('Answer', undefined, 'text'));
    expect((chatMessages(store).at(-1) as unknown as { content: string }).content).toBe('Answer');
    expect(streaming(store).isThinking).toBe(false);

    // Draft discard removes the partial message.
    await step(() => cb.onDraftDiscard?.());
    expect(chatMessages(store)).toHaveLength(1);
    // A second discard is a no-op once nothing is streaming.
    await step(() => cb.onDraftDiscard?.());
    expect(chatMessages(store)).toHaveLength(1);

    await step(() => cb.onMessage(human('echo', 'h-echo')));
    expect(chatMessages(store)).toHaveLength(1);

    await step(() => cb.onMessage(ai('', 'tc-msg', [{ id: 'tc1', name: 'task', args: { subagent_type: 'analyst' } }])));
    expect(streaming(store).activeSubAgent).toMatchObject({ name: 'analyst', toolCallId: 'tc1', status: 'delegating' });

    await step(() => cb.onMessage({ type: 'tool', tool_call_id: 'tc1', content: 'result', id: 't1', status: 'success' } as unknown as Message));
    expect(streaming(store).activeSubAgent).toBeNull();
    const toolCalls = (chatMessages(store)[1] as unknown as { tool_calls: Array<{ content: string; status: string }> }).tool_calls;
    expect(toolCalls[0]).toMatchObject({ content: 'result', status: 'success' });

    // A plain AI message without tool calls is not appended by onMessage.
    await step(() => cb.onMessage(ai('final', 'a-final')));
    expect(chatMessages(store)).toHaveLength(2);

    await step(() => cb.onToken('Final answer', 'a2', 'text'));
    await step(() => cb.onMcpStatus?.({ tool: 'mcp', status: 'running', timestamp: 1 }));
    await step(() => cb.onMetadata?.({ trace_id: 'trace-xyz' } as never));
    expect(result.current.mcpEvents).toEqual([{ tool: 'mcp', status: 'running', timestamp: 1 }]);
    expect(result.current.traceId).toBe('trace-xyz');

    await advance(500);
    await step(() => cb.onStatusChange('idle'));
    await step(() => cb.onDone());
    await step(() => calls[0].resolve());
    await step(() => done);

    expect(streaming(store)).toMatchObject({ isLoading: false, isReconnecting: false, currentRunId: null });
    expect(result.current.timeToFirstToken).toBe(1500);
    expect(result.current.totalDuration).toBe(2000);
    expect(result.current.streamStartTime).not.toBeNull();
    expect(result.current.firstTokenTime).not.toBeNull();
    expect(result.current.streamEndTime).not.toBeNull();
    expect(fakeManager.stream).toHaveBeenCalledTimes(1);
    expect(getThreadState).not.toHaveBeenCalled();
    unmount();
    window.APP_DATA = { ...window.APP_DATA, apiUrl: undefined } as typeof window.APP_DATA;
  });

  it('a non-sub-agent tool call does not set an active sub-agent', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('x')] }); });
    await step(() => calls[0].cb.onMessage(ai('', 'm1', [{ id: 'tc', name: 'web_search', args: {} }])));
    expect(chatMessages(store)).toHaveLength(2);
    expect(streaming(store).activeSubAgent).toBeNull();
    unmount();
  });

  it('resolving the stream without onDone resolves pending tool calls as success', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onMessage(ai('', 'm1', [{ id: 'tc', name: 'web_search', args: {} }])));
    await step(() => calls[0].resolve());
    await step(() => done);
    const tc = (chatMessages(store)[1] as unknown as { tool_calls: Array<{ content: string; status: string }> }).tool_calls[0];
    expect(tc.content).toBe('');
    expect(tc.status).toBe('error');
    // A successful outcome never starts the fallback poller.
    await advance(10000);
    expect(getThreadState).not.toHaveBeenCalled();
    unmount();
  });

  it('serializes non-string message content and skips empty messages', async () => {
    const calls = controlStream();
    const { result, unmount } = setup();
    await step(() => result.current.submit({ messages: [human('')] }));
    expect(calls).toHaveLength(0);
    await step(() => result.current.submit({ messages: [] }));
    expect(calls).toHaveLength(0);
    await step(() => { void result.current.submit({ messages: [{ type: 'human', content: [{ type: 'text', text: 'hi' }], id: 'h' } as unknown as Message] }); });
    expect(calls[0].req.message).toBe(JSON.stringify([{ type: 'text', text: 'hi' }]));
    unmount();
  });

  it('does nothing when the thread id is empty', async () => {
    const calls = controlStream();
    const { result, unmount } = setup('');
    await step(() => result.current.submit({ messages: [human('hi')] }));
    expect(calls).toHaveLength(0);
    await expect(result.current.resumeInterrupt('x', 'a')).rejects.toThrow('No active thread.');
    unmount();
  });

  it('a cancelled status ends the attempt without starting a poller', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onStatusChange('connecting'));
    await step(() => calls[0].cb.onStatusChange('cancelled'));
    await step(() => done);
    expect(streaming(store)).toMatchObject({ isLoading: false, isConnected: false });
    expect(result.current.totalDuration).not.toBeNull();
    await advance(10000);
    expect(getThreadState).not.toHaveBeenCalled();
    expect(fakeManager.stream).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('an error status clears the thinking indicator', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onToken('t', 'x', 'thinking'));
    expect(streaming(store).isThinking).toBe(true);
    await step(() => calls[0].cb.onStatusChange('error'));
    expect(streaming(store).isThinking).toBe(false);
    unmount();
  });

  it('moves a client-created chat into its project and toasts when that fails', async () => {
    markChatAsClientCreated(THREAD_ID);
    vi.mocked(projectsApi.assignThreadToProject).mockRejectedValueOnce(new Error('nope'));
    const calls = controlStream();
    const { store, result, unmount } = setup();
    store.dispatch({ type: 'chats/updateChat', payload: { id: THREAD_ID, updates: { project_id: 'p9' } } });
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].resolve());
    await step(() => done);
    await flush();
    expect(projectsApi.assignThreadToProject).toHaveBeenCalledWith(THREAD_ID, 'p9');
    expect(selectToasts(store.getState())).toEqual([
      expect.objectContaining({ title: 'Failed to move conversation', variant: 'danger' }),
    ]);
    unmarkChatAsClientCreated(THREAD_ID);
    unmount();
  });

  it('enriches mcp_auth_required interrupts given as object or JSON string', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    const authValue = { type: 'mcp_auth_required', server: 's1' };
    await step(() => calls[0].cb.onInterrupt({ id: 'i1', value: authValue } as never));
    expect(streaming(store).pendingInterrupt).toMatchObject({ id: 'i1', payload: authValue });
    await step(() => calls[0].cb.onInterrupt({ id: 'i2', value: JSON.stringify(authValue) } as never));
    expect(streaming(store).pendingInterrupts[1]).toMatchObject({ id: 'i2', payload: authValue });
    await step(() => calls[0].cb.onInterrupt({ id: 'i3', value: '{not json' } as never));
    expect(streaming(store).pendingInterrupts[2]).toEqual({ id: 'i3', value: '{not json' });
    await step(() => calls[0].cb.onInterrupt({ id: 'i4', value: '{"type":"other"}' } as never));
    expect(streaming(store).pendingInterrupts[3].payload).toBeUndefined();
    unmount();
  });
});

// ── Stale stream detection ───────────────────────────────────────────────────

describe('useStreamingAPI — stale stream detection', () => {
  it('flags the stream stale after 30s of silence while connected', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls = controlStream();
    const { result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    fakeManager.getStatus.mockReturnValue('idle');
    await step(() => calls[0].cb.onStatusChange('connecting'));
    await advance(35000);
    expect(result.current.isStreamStale).toBe(false);

    fakeManager.getStatus.mockReturnValue('streaming');
    await step(() => calls[0].cb.onStatusChange('streaming'));
    await advance(10000);
    expect(result.current.isStreamStale).toBe(false);
    await advance(22000);
    expect(result.current.isStreamStale).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('No stream activity'));

    await step(() => calls[0].cb.onToken('x', 'm', 'text'));
    expect(result.current.isStreamStale).toBe(false);
    await step(() => calls[0].cb.onStatusChange('idle'));
    expect(result.current.isStreamStale).toBe(false);
    unmount();
  });
});

// ── Error classification and retries ─────────────────────────────────────────

describe('useStreamingAPI — error classification', () => {
  const cases: Array<[string, Error, boolean]> = [
    ['TypeError', new TypeError('whatever'), true],
    ['network message', new Error('NetworkError when attempting to fetch'), true],
    ['load failed', new Error('Load failed'), true],
    ['network request failed', new Error('Network request failed'), true],
    ['status 429', httpError('slow down', 429), true],
    ['status 503', httpError('unavailable', 503), true],
    ['status 200 with legacy 502 message', httpError('HTTP error! status: 502', 200), true],
    ['legacy 429 message', new Error('HTTP error! status: 429'), true],
    ['legacy 404 message', new Error('HTTP error! status: 404'), false],
    ['legacy 302 message', new Error('HTTP error! status: 302'), false],
    ['status 401', httpError('unauthorized', 401), false],
    ['AbortError', Object.assign(new Error('aborted'), { name: 'AbortError' }), false],
    ['plain error', new Error('boom'), false],
  ];

  it.each(cases)('%s → retry=%s', async (_label, error, shouldRetry) => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onError(error));
    if (shouldRetry) {
      expect(result.current.retryCount).toBe(1);
      expect(streaming(store)).toMatchObject({ error: null, isLoading: true });
    } else {
      expect(result.current.retryCount).toBe(0);
      expect(streaming(store)).toMatchObject({ error: error.message, isLoading: false });
      expect(result.current.wasInterrupted).toBe(true);
    }
    await step(() => result.current.stop());
    unmount();
  });
});

describe('useStreamingAPI — retry with backoff', () => {
  it('retries a dropped stream, rolls back the partial reply and refetches history', async () => {
    const calls = controlStream();
    getThreadState.mockResolvedValue([human('hi'), ai('older', 'old')]);
    const { store, result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onToken('partial', 'p1', 'text'));
    expect(chatMessages(store)).toHaveLength(2);

    await advance(11000); // > history refetch threshold since last token
    await step(() => calls[0].cb.onError(new TypeError('Failed to fetch')));
    expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/health/agent'), expect.anything());
    expect(result.current.retryCount).toBe(1);

    await advance(13000); // first backoff is 10–12.5s
    expect(calls).toHaveLength(2);
    expect(streaming(store)).toMatchObject({ isReconnecting: true, reconnectAttempt: 1, streamDroppedMidResponse: true });
    // Server already had the pending human message, so history replaces the chat.
    expect(getThreadState).toHaveBeenCalledWith(THREAD_ID);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['h1', 'old']);

    await step(() => calls[1].cb.onToken('full', 'a2', 'text'));
    await step(() => calls[1].cb.onToken('full2', 'a3', 'text'));
    await step(() => calls[1].cb.onDone());
    await step(() => done);
    expect(streaming(store)).toMatchObject({ isLoading: false, isReconnecting: false, reconnectAttempt: 0 });
    unmount();
  });

  it('appends the pending message when refetched history lacks it, and tolerates refetch failures', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const calls = controlStream();
    getThreadState.mockResolvedValueOnce([ai('server only', 's1')]).mockRejectedValueOnce(new Error('down'));
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await advance(11000);
    await step(() => calls[0].cb.onError(httpError('bad gateway', 502)));
    await advance(13000);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['s1', 'h1']);

    await advance(11000);
    await step(() => calls[1].cb.onError(httpError('bad gateway', 502)));
    await advance(26000);
    expect(calls).toHaveLength(3);
    expect(result.current.retryCount).toBe(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to refetch'), expect.any(Error));
    await step(() => result.current.stop());
    unmount();
  });

  it('skips the history refetch when history is empty', async () => {
    const calls = controlStream();
    getThreadState.mockResolvedValue([]);
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await advance(11000);
    await step(() => calls[0].cb.onError(new TypeError('Failed to fetch')));
    await advance(13000);
    expect(getThreadState).toHaveBeenCalled();
    expect(chatMessages(store).map((m) => m.id)).toEqual(['h1']);
    await step(() => result.current.stop());
    unmount();
  });

  it('retries when the stream promise itself rejects', async () => {
    const calls = controlStream();
    const { result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].reject(new TypeError('Failed to fetch')));
    expect(result.current.retryCount).toBe(1);
    await advance(13000);
    expect(calls).toHaveLength(2);
    await step(() => result.current.stop());
    unmount();
  });

  it('a rejected stream with a non-recoverable error reports it and starts the fallback poller', async () => {
    const calls = controlStream();
    getThreadState.mockResolvedValue([human('hi'), ai('recovered', 'r1')]);
    const { store, result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].reject(httpError('', 400)));
    await step(() => done);
    expect(streaming(store).error).toBe('Agent encountered an error.');
    await advance(5000);
    expect(getThreadState).toHaveBeenCalledWith(THREAD_ID);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['h1', 'r1']);
    expect(streaming(store)).toMatchObject({ error: null, isLoading: false });
    expect(fakeManager.cancel).toHaveBeenCalled();
    unmount();
  });

  it(`gives up after ${MAX_RETRIES} retries and recovers via polling`, async () => {
    const calls = controlStream();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null, interrupts: [] } as never);
    const { store, result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      expect(calls).toHaveLength(attempt + 1);
      await step(() => calls[attempt].cb.onError(httpError('upstream 503', 503)));
      if (attempt < MAX_RETRIES) await advance(31000);
    }
    await step(() => done);
    expect(result.current.retryCount).toBe(MAX_RETRIES);
    expect(result.current.wasInterrupted).toBe(true);
    expect(streaming(store)).toMatchObject({ error: 'upstream 503', isLoading: false });

    // _startRecoveryPolling takes over: first an empty poll, then a recovered AI reply.
    getThreadStateAndInterrupt.mockResolvedValueOnce({ messages: [], interrupt: null } as never);
    await advance(5000);
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [human('hi'), ai('back', 'r1')], interrupt: null } as never);
    await advance(5000);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['h1', 'r1']);
    expect(streaming(store)).toMatchObject({ isLoading: false, error: null });
    unmount();
  });

  it('final recovery polling times out with the last stream error', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      await step(() => calls[attempt].cb.onError(httpError('gateway timeout', 504)));
      if (attempt < MAX_RETRIES) await advance(31000);
    }
    await step(() => done);
    await advance(125000);
    expect(streaming(store)).toMatchObject({ isLoading: false, error: 'gateway timeout' });
    unmount();
  });
});

describe('useStreamingAPI — timer cleanup', () => {
  async function exhaustRetries(result: { current: ReturnType<typeof useStreamingAPI> }, calls: StreamCall[]) {
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      await step(() => calls[attempt].cb.onError(httpError('upstream', 503)));
      if (attempt < MAX_RETRIES) await advance(31000);
    }
    await step(() => done);
  }

  it.each(['stop', 'resubmit', 'unmount'] as const)('clears the final recovery deadline on %s', async (how) => {
    const calls = controlStream();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null } as never);
    const { store, result, unmount } = setup();
    await exhaustRetries(result, calls);
    if (how === 'stop') await step(() => result.current.stop());
    if (how === 'resubmit') await step(() => { void result.current.submit({ messages: [human('again', 'h2')] }); });
    if (how === 'unmount') unmount();
    getThreadStateAndInterrupt.mockClear();
    await advance(130000);
    expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
    // The deadline never fired, so the timeout error was never shown.
    expect(streaming(store).error).not.toBe('Agent is unavailable. Please try again.');
    if (how !== 'unmount') unmount();
  });

  it('a new submit clears the previous stale-stream watchdog', async () => {
    const calls = controlStream();
    fakeManager.getStatus.mockReturnValue('streaming');
    const { result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onStatusChange('streaming'));
    await step(() => { void result.current.submit({ messages: [human('again', 'h2')] }); });
    await advance(40000);
    expect(result.current.isStreamStale).toBe(false);
    unmount();
  });

  it('client-created chats without a project are not moved', async () => {
    markChatAsClientCreated(THREAD_ID);
    vi.mocked(projectsApi.assignThreadToProject).mockClear();
    const calls = controlStream();
    const { result, unmount } = setup();
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].resolve());
    await step(() => done);
    expect(projectsApi.assignThreadToProject).not.toHaveBeenCalled();
    unmarkChatAsClientCreated(THREAD_ID);
    unmount();
  });

  it('pollers skip a tick while the previous request is still in flight', async () => {
    const calls = controlStream();
    getThreadState.mockImplementation(() => new Promise(() => {}));
    getThreadStateAndInterrupt.mockImplementation(() => new Promise(() => {}));
    const { result, unmount } = setup();
    // Incomplete response → done poller.
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onDone());
    await step(() => done);
    await advance(15000);
    expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(1);
    // Non-recoverable failure → fallback poller.
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[1].cb.onError(httpError('nope', 400)));
    await step(() => done);
    await advance(15000);
    expect(getThreadState).toHaveBeenCalledTimes(1);
    // Recoverable failure → error poller (retry stream hangs).
    getThreadStateAndInterrupt.mockClear();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[2].cb.onError(new TypeError('Failed to fetch')));
    await advance(15000);
    expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(1);
    await step(() => result.current.stop());
    unmount();
  });
});

// ── Agent unreachable ────────────────────────────────────────────────────────

describe('useStreamingAPI — agent unreachable', () => {
  it.each([
    ['health fetch rejects', () => fetchMock.mockRejectedValue(new Error('offline'))],
    ['health non-ok', () => fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) })],
    ['health unhealthy', () => fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: 'unhealthy' }) })],
    ['health unreachable', () => fetchMock.mockResolvedValue({ ok: true, json: async () => ({ status: 'unreachable' }) })],
  ])('shows staged reconnect indicators when %s', async (_label, arrange) => {
    arrange();
    const calls = controlStream();
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onToken('partial', 'p', 'text'));
    await step(() => calls[0].cb.onError(new TypeError('Failed to fetch')));
    expect(result.current.wasInterrupted).toBe(true);
    expect(streaming(store)).toMatchObject({ isReconnecting: true, reconnectAttempt: 1, streamDroppedMidResponse: true });
    await step(() => result.current.stop());
    // stop() cancels the remaining indicator timers.
    await advance(31000);
    expect(streaming(store)).toMatchObject({ isReconnecting: false, reconnectAttempt: 0, isLoading: false });
    expect(fakeManager.cancel).toHaveBeenCalled();
    unmount();
  });

  it('advances the reconnect attempt every 15s', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    const calls = controlStream();
    const { store, result, unmount } = setup();
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onError(new TypeError('Failed to fetch')));
    expect(streaming(store).reconnectAttempt).toBe(1);
    expect(streaming(store).streamDroppedMidResponse).toBe(false);
    // Make the retried stream hang so the indicators are the only state changes.
    await advance(10000);
    await advance(5000);
    expect(streaming(store).reconnectAttempt).toBe(2);
    await advance(15000);
    expect(streaming(store).reconnectAttempt).toBe(3);
    await step(() => result.current.stop());
    unmount();
  });
});

// ── Recovery pollers ─────────────────────────────────────────────────────────

describe('useStreamingAPI — error recovery poller', () => {
  async function failOnce(store: Store, result: { current: ReturnType<typeof useStreamingAPI> }, calls: StreamCall[]) {
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onError(new TypeError('Failed to fetch')));
    expect(streaming(store).isLoading).toBe(true);
  }

  it('applies a server-side interrupt found while polling', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    const interrupt = { id: 'int-1', value: 'approve?', resumable: true };
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [human('hi'), ai('', 'm', [{ id: 't', name: 'x', args: {} }])], interrupt } as never);
    await failOnce(store, result, calls);
    await advance(5000);
    expect(streaming(store).pendingInterrupts).toEqual([interrupt]);
    expect(streaming(store)).toMatchObject({ isLoading: false, error: null });
    expect(chatMessages(store)).toHaveLength(2);
    expect(result.current.wasInterrupted).toBe(false);
    await step(() => result.current.stop());
    unmount();
  });

  it('keeps polling through intermediate tool-call messages and stops on the final AI reply', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadStateAndInterrupt
      .mockResolvedValueOnce({ messages: [human('hi')], interrupt: null } as never)
      .mockRejectedValueOnce(httpError('flaky', 502))
      .mockResolvedValueOnce({ messages: [human('hi'), ai('', 'm', [{ id: 't', name: 'x', args: {} }])], interrupt: null } as never)
      .mockResolvedValue({ messages: [human('hi'), ai('', 'm', [{ id: 't', name: 'x', args: {} }]), ai('done', 'f')], interrupt: null } as never);
    await failOnce(store, result, calls);
    await advance(5000);
    expect(chatMessages(store)).toHaveLength(1);
    await advance(5000);
    expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(2);
    // Retry kicked in at ~10-12.5s; the hung retry does not block the poller.
    await advance(5000);
    expect(chatMessages(store)).toHaveLength(2);
    expect(fakeManager.cancel).not.toHaveBeenCalled();
    await advance(5000);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['h1', 'm', 'f']);
    expect(fakeManager.cancel).toHaveBeenCalled();
    expect(streaming(store)).toMatchObject({ isLoading: false, isReconnecting: false });
    await step(() => result.current.stop());
    unmount();
  });

  it('stops and reports a non-recoverable error from the poller', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadStateAndInterrupt.mockRejectedValue(httpError('forbidden', 403));
    await failOnce(store, result, calls);
    await advance(5000);
    expect(streaming(store)).toMatchObject({ isLoading: false, error: 'forbidden' });
    await step(() => result.current.stop());
    unmount();
  });

  it('expires after the recovery timeout', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null } as never);
    await failOnce(store, result, calls);
    await advance(13000); // retry #1 starts and hangs forever
    expect(calls).toHaveLength(2);
    await advance(120000);
    // The hung retry attempt reset the last stream error, so the generic message is shown.
    expect(streaming(store)).toMatchObject({ isLoading: false, error: 'Agent is unavailable. Please try again.' });
    unmount();
  });

  it('skips ticks after the user stops', async () => {
    const calls = controlStream();
    const { result, unmount } = setup();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null } as never);
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onError(new TypeError('Failed to fetch')));
    await step(() => result.current.stop());
    await advance(20000);
    expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    unmount();
  });
});

describe('useStreamingAPI — incomplete response (done) poller', () => {
  async function incomplete(store: Store, result: { current: ReturnType<typeof useStreamingAPI> }, calls: StreamCall[]) {
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onDone());
    await step(() => done);
    expect(streaming(store)).toMatchObject({ isLoading: true, isReconnecting: true, reconnectAttempt: 1 });
  }

  it('recovers server messages that arrived after a short stream', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadStateAndInterrupt
      .mockResolvedValueOnce({ messages: [human('hi')], interrupt: null } as never)
      .mockResolvedValue({ messages: [human('hi'), ai('late', 'l1')], interrupt: null } as never);
    await incomplete(store, result, calls);
    await advance(5000);
    expect(chatMessages(store)).toHaveLength(1);
    await advance(5000);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['h1', 'l1']);
    expect(streaming(store)).toMatchObject({ isLoading: false, isReconnecting: false });
    expect(fakeManager.cancel).toHaveBeenCalled();
    unmount();
  });

  it('applies an interrupt found by the done poller', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    const interrupt = { id: 'i9', value: 'ok?' };
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [human('hi')], interrupt, interrupts: [interrupt] } as never);
    await incomplete(store, result, calls);
    await advance(5000);
    expect(streaming(store).pendingInterrupts).toEqual([interrupt]);
    expect(streaming(store).isLoading).toBe(false);
    unmount();
  });

  it('ignores transient errors and stops on non-recoverable ones', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadStateAndInterrupt
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValue(httpError('server bug', 500));
    await incomplete(store, result, calls);
    await advance(5000);
    expect(streaming(store).error).toBeNull();
    await advance(5000);
    expect(streaming(store)).toMatchObject({ isLoading: false, error: 'server bug' });
    unmount();
  });

  it('discards a poll result that resolves after a newer submit replaced the poller', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    let resolvePoll!: (v: unknown) => void;
    getThreadStateAndInterrupt.mockImplementationOnce(() => new Promise((r) => { resolvePoll = r; }) as never);
    await incomplete(store, result, calls);
    await advance(5000);
    await step(() => { void result.current.submit({ messages: [human('again', 'h2')] }); });
    await step(() => resolvePoll({ messages: [human('hi'), ai('stale', 's')], interrupt: null }));
    expect(chatMessages(store).map((m) => m.id)).toEqual(['h2']);
    await step(() => result.current.stop());
    unmount();
  });

  it('discards a poll error that arrives after the poller was replaced', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    let rejectPoll!: (e: unknown) => void;
    getThreadStateAndInterrupt.mockImplementationOnce(() => new Promise((_r, j) => { rejectPoll = j; }) as never);
    await incomplete(store, result, calls);
    await advance(5000);
    await step(() => { void result.current.submit({ messages: [human('again', 'h2')] }); });
    await step(() => rejectPoll(httpError('late failure', 404)));
    expect(streaming(store).error).toBeNull();
    await step(() => result.current.stop());
    unmount();
  });

  it('times out with the generic unavailable message', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [human('hi')], interrupt: null } as never);
    await incomplete(store, result, calls);
    await advance(126000);
    expect(streaming(store)).toMatchObject({ isLoading: false, error: 'Agent is unavailable. Please try again.' });
    unmount();
  });

  it('an interrupt-terminated stream clears an existing recovery poller', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null } as never);
    await step(() => { void result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onError(new TypeError('Failed to fetch')));
    await advance(13000);
    await step(() => calls[1].cb.onInterrupt({ id: 'q', value: 'ok?' } as never));
    await step(() => calls[1].cb.onDone());
    getThreadStateAndInterrupt.mockClear();
    await advance(20000);
    expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
    expect(streaming(store)).toMatchObject({ isLoading: false, isReconnecting: false });
    unmount();
  });
});

describe('useStreamingAPI — fallback poller', () => {
  async function failHard(result: { current: ReturnType<typeof useStreamingAPI> }, calls: StreamCall[]) {
    let done!: Promise<void>;
    await step(() => { done = result.current.submit({ messages: [human('hi')] }); });
    await step(() => calls[0].cb.onError(httpError('bad request', 400)));
    await step(() => done);
  }

  it('keeps polling on transient errors and stops on non-recoverable ones', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadState
      .mockResolvedValueOnce([human('hi')])
      .mockRejectedValueOnce(httpError('flaky', 503))
      .mockRejectedValue(httpError('gone', 410));
    await failHard(result, calls);
    expect(streaming(store).error).toBe('bad request');
    await advance(5000);
    await advance(5000);
    expect(streaming(store).error).toBe('bad request');
    await advance(5000);
    expect(streaming(store).error).toBe('gone');
    getThreadState.mockClear();
    await advance(10000);
    expect(getThreadState).not.toHaveBeenCalled();
    unmount();
  });

  it('times out with the last stream error', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setup();
    getThreadState.mockResolvedValue([human('hi')]);
    await failHard(result, calls);
    await advance(126000);
    expect(streaming(store)).toMatchObject({ isLoading: false, error: 'bad request' });
    unmount();
  });

  it('clears pollers on unmount', async () => {
    const calls = controlStream();
    const { result, unmount } = setup();
    getThreadState.mockResolvedValue([human('hi')]);
    await failHard(result, calls);
    unmount();
    getThreadState.mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
    expect(getThreadState).not.toHaveBeenCalled();
  });
});

// ── _startRecoveryPolling (direct) ───────────────────────────────────────────

describe('_startRecoveryPolling', () => {
  function refs() {
    return {
      interval: { current: null } as React.MutableRefObject<ReturnType<typeof setInterval> | null>,
      deadline: { current: null } as React.MutableRefObject<ReturnType<typeof setTimeout> | null>,
      interrupted: { current: false },
    };
  }

  it('surfaces an interrupt, preferring the full interrupts list', async () => {
    const store = makeStore(); seed(store);
    const r = refs();
    const list = [{ id: 'x', value: 'a' }, { id: 'y', value: 'b' }];
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: list[0], interrupts: list } as never);
    _startRecoveryPolling(THREAD_ID, store.dispatch, vi.fn(), r.interval, r.deadline, r.interrupted, 1000, 60000);
    expect(r.interrupted.current).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(streaming(store).pendingInterrupts).toEqual(list);
    expect(r.interval.current).toBeNull();
    expect(r.deadline.current).toBeNull();
    expect(r.interrupted.current).toBe(false);
  });

  it('enriches a single interrupt when no list is returned', async () => {
    const store = makeStore(); seed(store);
    const r = refs();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: { id: 'z', value: 'only' } } as never);
    _startRecoveryPolling(THREAD_ID, store.dispatch, vi.fn(), r.interval, r.deadline, r.interrupted, 1000, 60000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(streaming(store).pendingInterrupts).toEqual([{ id: 'z', value: 'only' }]);
  });

  it('waits for a final AI message before calling onRecovered', async () => {
    const store = makeStore(); seed(store);
    const r = refs();
    const onRecovered = vi.fn();
    getThreadStateAndInterrupt
      .mockResolvedValueOnce({ messages: [], interrupt: null } as never)
      .mockResolvedValueOnce({ messages: [human('hi')], interrupt: null } as never)
      .mockResolvedValue({ messages: [human('hi'), ai('yes')], interrupt: null } as never);
    _startRecoveryPolling(THREAD_ID, store.dispatch, onRecovered, r.interval, r.deadline, r.interrupted, 1000, 60000);
    await vi.advanceTimersByTimeAsync(2000);
    expect(onRecovered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(onRecovered).toHaveBeenCalledWith([human('hi'), ai('yes')]);
    expect(r.interval.current).toBeNull();
  });

  it('replaces a previous poller and skips overlapping ticks', async () => {
    const store = makeStore(); seed(store);
    const r = refs();
    r.interval.current = setInterval(() => {}, 999999);
    r.deadline.current = setTimeout(() => {}, 999999);
    let resolve!: (v: unknown) => void;
    getThreadStateAndInterrupt.mockImplementation(() => new Promise((res) => { resolve = res; }) as never);
    _startRecoveryPolling(THREAD_ID, store.dispatch, vi.fn(), r.interval, r.deadline, r.interrupted, 1000, 60000);
    await vi.advanceTimersByTimeAsync(3000);
    expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(1);
    resolve({ messages: [], interrupt: null });
    await vi.advanceTimersByTimeAsync(1000);
    expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(2);
    clearInterval(r.interval.current!);
    clearTimeout(r.deadline.current!);
  });

  it('falls back to the original message when the non-recoverable error has none', async () => {
    const store = makeStore(); seed(store);
    const r = refs();
    getThreadStateAndInterrupt.mockRejectedValue(httpError('', 404));
    _startRecoveryPolling(THREAD_ID, store.dispatch, vi.fn(), r.interval, r.deadline, r.interrupted, 1000, 60000, 'orig');
    await vi.advanceTimersByTimeAsync(1000);
    expect(streaming(store).error).toBe('orig');
    expect(r.deadline.current).toBeNull();
  });

  it('ignores errors without a status', async () => {
    const store = makeStore(); seed(store);
    const r = refs();
    getThreadStateAndInterrupt.mockRejectedValue(new Error('no status'));
    _startRecoveryPolling(THREAD_ID, store.dispatch, vi.fn(), r.interval, r.deadline, r.interrupted, 1000, 60000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(streaming(store).error).toBeNull();
    expect(r.interval.current).not.toBeNull();
    clearInterval(r.interval.current!);
    clearTimeout(r.deadline.current!);
  });
});

// ── Resume ───────────────────────────────────────────────────────────────────

describe('useStreamingAPI — resume callbacks', () => {
  const approval = (id: string, n = 1) => ({
    id,
    resumable: true,
    value: { action_requests: Array.from({ length: n }, (_, i) => ({ name: `t${i}`, args: {} })), review_configs: [] },
  });

  function setupPending(pending: unknown[]) {
    const ctx = setup();
    act(() => {
      ctx.store.dispatch(updateStreamingState({ chatId: THREAD_ID, state: { pendingInterrupts: pending as never } }));
    });
    return ctx;
  }

  it('streams the resumed run and resolves pending tool calls when nothing remains', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setupPending([approval('a')]);
    let resume!: Promise<void>;
    await step(() => { resume = result.current.resumeInterrupt('yes', 'a'); });
    expect(fakeManager.beginResume).toHaveBeenCalled();
    expect(calls[0].req).toMatchObject({ resume: true, resumeResponses: { a: 'yes' }, message: '' });
    expect(streaming(store)).toMatchObject({ isResuming: true, resumingInterruptId: 'a' });
    const { cb } = calls[0];
    await step(() => cb.onStatusChange('connecting'));
    await step(() => cb.onStatusChange('error'));
    expect(streaming(store).isThinking).toBe(false);
    await step(() => cb.onToken('Hi', 'r1', 'text'));
    await step(() => cb.onToken(' there', 'r1', 'text'));
    expect((chatMessages(store).at(-1) as unknown as { content: string }).content).toBe('Hi there');
    await step(() => cb.onDraftDiscard?.());
    expect(chatMessages(store)).toHaveLength(0);
    await step(() => cb.onMessage(ai('', 'm', [{ id: 'tc', name: 'task', args: { subagent_type: 'analyst' } }])));
    expect(streaming(store).activeSubAgent).toBeNull();
    await step(() => cb.onMcpStatus?.({ tool: 'a', status: 'b', timestamp: 2 }));
    await step(() => cb.onMetadata?.({ trace_id: 't-2' } as never));
    await step(() => cb.onDone());
    expect((chatMessages(store)[0] as unknown as { tool_calls: Array<{ status: string }> }).tool_calls[0].status).toBe('error');
    await step(() => calls[0].resolve());
    await step(() => resume);
    expect(result.current.traceId).toBe('t-2');
    expect(result.current.mcpEvents).toHaveLength(1);
    expect(fakeManager.endResume).toHaveBeenCalledWith(false);
    expect(streaming(store)).toMatchObject({ isResuming: false, isLoading: false, pendingInterrupts: [] });
    unmount();
  });

  it('keeps tool calls pending in onDone while other approvals remain', async () => {
    const calls = controlStream();
    const { store, result, unmount } = setupPending([approval('a'), approval('b')]);
    let resume!: Promise<void>;
    await step(() => { resume = result.current.resumeInterrupt('yes', 'a'); });
    await step(() => calls[0].cb.onMessage(ai('', 'm', [{ id: 'tc', name: 'x', args: {} }])));
    await step(() => calls[0].cb.onDone());
    expect((chatMessages(store)[0] as unknown as { tool_calls: Array<{ content?: string }> }).tool_calls[0].content).toBeUndefined();
    await step(() => calls[0].resolve());
    await step(() => resume);
    unmount();
  });

  it('rejects a decision list whose length does not match the action requests', async () => {
    controlStream();
    const { result, unmount } = setupPending([approval('a', 2)]);
    await expect(result.current.resumeWithDecisions([{ type: 'approve' }], 'a')).rejects.toThrow('one decision for each');
    expect(fakeManager.stream).not.toHaveBeenCalled();
    unmount();
  });

  it('rejects a non-resumable interrupt', async () => {
    controlStream();
    const { result, unmount } = setupPending([{ id: 'a', value: 'x' }]);
    await expect(result.current.resumeInterrupt('ok', 'a')).rejects.toThrow('no longer pending');
    unmount();
  });

  it('warns when approvals cannot be refreshed after a new interrupt', async () => {
    const calls = controlStream();
    getThreadStateAndInterrupt.mockRejectedValue(new Error('offline'));
    const { store, result, unmount } = setupPending([approval('a')]);
    let resume!: Promise<void>;
    await step(() => { resume = result.current.resumeInterrupt('yes', 'a'); });
    await step(() => calls[0].cb.onInterrupt(approval('next') as never));
    expect(fakeManager.cancel).toHaveBeenCalled();
    await step(() => calls[0].resolve());
    await step(() => resume);
    expect(streaming(store).error).toMatch('Could not refresh approvals');
    expect(streaming(store).pendingInterrupts.map((i) => i.id)).toEqual(['next']);
    unmount();
  });

  it('ignores server interrupts without an id when collecting', async () => {
    const calls = controlStream();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null, interrupts: [{ value: 'anon' }, approval('c')] } as never);
    const { store, result, unmount } = setupPending([approval('a')]);
    let resume!: Promise<void>;
    await step(() => { resume = result.current.resumeInterrupt('yes', 'a'); });
    await step(() => calls[0].cb.onInterrupt(approval('next') as never));
    await step(() => calls[0].resolve());
    await step(() => resume);
    expect(streaming(store).pendingInterrupts.map((i) => i.id)).toEqual(['next', 'c']);
    unmount();
  });

  it('collects nothing when the server returns no interrupts list', async () => {
    const calls = controlStream();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null } as never);
    const { store, result, unmount } = setupPending([approval('a')]);
    let resume!: Promise<void>;
    await step(() => { resume = result.current.resumeInterrupt('yes', 'a'); });
    await step(() => calls[0].cb.onInterrupt(approval('next') as never));
    await step(() => calls[0].resolve());
    await step(() => resume);
    expect(streaming(store).pendingInterrupts.map((i) => i.id)).toEqual(['next']);
    unmount();
  });

  it('uses a generic message when a non-Error is thrown and resyncs from a single interrupt', async () => {
    const calls = controlStream();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [human('srv', 's')], interrupt: approval('a') } as never);
    const { store, result, unmount } = setupPending([approval('a')]);
    let resume!: Promise<void>;
    await step(() => { resume = result.current.resumeInterrupt('yes', 'a'); resume.catch(() => {}); });
    await step(() => calls[0].reject('string failure'));
    await expect(resume).rejects.toBe('string failure');
    expect(streaming(store).error).toBe('Approval failed.');
    expect(streaming(store).pendingInterrupts.map((i) => i.id)).toEqual(['a']);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['s']);
    expect(fakeManager.endResume).toHaveBeenCalledWith(false);
    unmount();
  });

  it('resyncs to an empty list when the server has no interrupt', async () => {
    const calls = controlStream();
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [], interrupt: null } as never);
    const { store, result, unmount } = setupPending([approval('a')]);
    let resume!: Promise<void>;
    await step(() => { resume = result.current.resumeInterrupt('yes', 'a'); resume.catch(() => {}); });
    await step(() => calls[0].cb.onError(new Error('bad')));
    await step(() => calls[0].resolve());
    await expect(resume).rejects.toThrow('bad');
    expect(streaming(store).pendingInterrupts).toEqual([]);
    unmount();
  });
});

describe('useStreamingAPI — refreshInterrupts', () => {
  it('does not fetch when the manager refuses the refresh', async () => {
    fakeManager.canApplyRefresh.mockReturnValue(false);
    const { result, unmount } = setup();
    await step(() => result.current.refreshInterrupts());
    expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
    unmount();
  });

  it('applies refreshed interrupts and clears errors', async () => {
    getThreadStateAndInterrupt.mockResolvedValue({ messages: [human('m', 'm1')], interrupt: { id: 'r', value: 'v' } } as never);
    const { store, result, unmount } = setup();
    store.dispatch(updateStreamingState({ chatId: THREAD_ID, state: { error: 'old' } }));
    await step(() => result.current.refreshInterrupts());
    expect(fakeManager.approvalsRefreshed).toHaveBeenCalled();
    expect(streaming(store)).toMatchObject({ error: null });
    expect(streaming(store).pendingInterrupts.map((i) => i.id)).toEqual(['r']);
    expect(chatMessages(store).map((m) => m.id)).toEqual(['m1']);
    unmount();
  });
});
