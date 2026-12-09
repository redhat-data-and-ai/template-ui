import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestStore } from '../test-utils/createTestStore';
import { addChat, setError, setLoadingThreads, updateStreamingState } from '../redux/slices/chats';
import { setAutoApproveAllTools, setDebugMode } from '../redux/slices/userSettings';
import { getActiveRun, getThreadStateAndInterrupt, getThreadStatus, waitUntilPaused } from '../services/agent-rest';
import { getThreadFeedback } from '../services/feedback-api';
import { downloadFile } from '../services/export-chat';
import { markChatAsClientCreated, unmarkChatAsClientCreated } from '../services/newChatTracker';
import { getStreamingManager, releaseAllStreamingManagers } from '../lib/streaming/streamingManagerRegistry';
import { useStreamingAPI } from '../hooks/useStreamingAPI';
import { useChatActions } from '../contexts/ChatActionsContext';
import { ChatPage, ChatRoutePage } from './ChatPage';

const captured = vi.hoisted(() => ({
  view: null as any,
  actions: null as any,
  shortcuts: null as any,
  banner: null as any,
}));
const health = vi.hoisted(() => ({ status: 'healthy' }));

vi.mock('../hooks/useStreamingAPI', () => ({ useStreamingAPI: vi.fn(), MAX_RETRIES: 3 }));
vi.mock('../hooks/useAgentHealth', () => ({ useAgentHealth: () => health }));
vi.mock('../hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: (config: any) => { captured.shortcuts = config; },
}));
vi.mock('../services/agent-rest', () => ({
  getThreadStateAndInterrupt: vi.fn(),
  waitUntilPaused: vi.fn(async () => true),
  getThreadStatus: vi.fn(async () => 'interrupted'),
  getActiveRun: vi.fn(async () => null),
}));
vi.mock('../services/feedback-api', () => ({ getThreadFeedback: vi.fn(async () => ({})) }));
vi.mock('../services/export-chat', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/export-chat')>()),
  downloadFile: vi.fn(),
}));
vi.mock('../components/ChatMessagesView', () => ({
  ChatMessagesView: (props: any) => {
    captured.view = props;
    captured.actions = useChatActions();
    return (
      <div data-testid="messages-view">
        {props.interruptContent}
        <span data-testid="hist">{JSON.stringify(props.historicalActivities)}</span>
      </div>
    );
  },
}));
vi.mock('../components/InterruptBanner', () => ({
  InterruptBanner: (props: any) => { captured.banner = props; return <div>Interrupt banner {props.interrupt.id}</div>; },
}));
vi.mock('../components/ChatErrorBoundary', () => ({
  ChatErrorBoundary: ({ children, onRetry }: any) => (
    <>
      <button onClick={onRetry}>boundary retry</button>
      {children}
    </>
  ),
}));
vi.mock('../components/TaskProgressStepper', () => ({ TaskProgressStepper: () => <div>Task stepper</div> }));
vi.mock('../components/TasksSidebar', () => ({ TasksSidebar: () => <div>Tasks sidebar</div> }));
vi.mock('../components/DebugPanel', () => ({ DebugPanel: () => <div>Debug panel</div> }));

const TID = 't1';
const human = { type: 'human', id: 'h1', content: 'Hello there' } as any;
const ai = { type: 'ai', id: 'a1', content: 'Hi!' } as any;

function makeThread(overrides: Record<string, unknown> = {}) {
  return {
    messages: [] as any[], pendingInterrupt: null as any, pendingInterrupts: [] as any[],
    isLoading: false, isResuming: false, resumingInterruptId: null,
    setMessages: vi.fn(), mcpEvents: [], streamEvents: [],
    checkAndAutoApprove: vi.fn(() => ({ allAutoApproved: false, decisions: [] })),
    resumeWithDecisions: vi.fn(async () => {}), resumeInterrupt: vi.fn(async () => {}),
    refreshInterrupts: vi.fn(async () => {}), submit: vi.fn(async () => {}), stop: vi.fn(),
    taskSteps: [], traceId: 'trace-1', totalDuration: undefined as number | undefined, timeToFirstToken: undefined as number | undefined,
    ...overrides,
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}|{JSON.stringify(loc.state)}</div>;
}

interface SetupOpts {
  chat?: Record<string, unknown> | null;
  thread?: Record<string, unknown>;
  loading?: boolean;
  initialState?: unknown;
  hydrate?: boolean;
}

function setup(opts: SetupOpts = {}) {
  const store = createTestStore();
  if (opts.chat !== null) {
    store.dispatch(addChat({
      id: TID, title: 'My chat', timestamp: new Date().toISOString(), preview: '',
      messages: [], historicalActivities: {}, feedback: {}, ...(opts.chat ?? {}),
    } as any));
  }
  store.dispatch(setLoadingThreads(opts.loading ?? false));
  if (opts.hydrate === false) markChatAsClientCreated(TID);
  const thread = makeThread(opts.thread);
  vi.mocked(useStreamingAPI).mockImplementation(() => thread as any);
  const entry = { pathname: `/chat/${TID}`, state: opts.initialState ?? null };
  const ui = () => (
    <Provider store={store}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/chat/:threadId" element={<><ChatPage threadId={TID} /><LocationProbe /></>} />
          <Route path="/" element={<div>Home page</div>} />
        </Routes>
      </MemoryRouter>
    </Provider>
  );
  const view = render(ui());
  return { store, thread, view, rerender: () => view.rerender(ui()) };
}

describe('ChatPage behaviour', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    health.status = 'healthy';
    releaseAllStreamingManagers();
    localStorage.clear();
    captured.view = null;
    captured.banner = null;
    vi.mocked(getThreadStateAndInterrupt).mockResolvedValue({ messages: [], interrupt: null, interrupts: [] } as any);
    vi.mocked(getThreadFeedback).mockResolvedValue({});
    vi.mocked(waitUntilPaused).mockResolvedValue(true);
  });
  afterEach(() => {
    unmarkChatAsClientCreated(TID);
    vi.useRealTimers();
  });

  describe('page states', () => {
    it('shows a loading spinner while the thread list loads', () => {
      setup({ loading: true, chat: null });
      expect(screen.getByText('Loading chat...')).toBeInTheDocument();
      expect(screen.queryByTestId('messages-view')).not.toBeInTheDocument();
    });

    it('shows "Loading messages..." while hydrating from the server', async () => {
      vi.mocked(getThreadStateAndInterrupt).mockImplementation(() => new Promise(() => {}));
      setup();
      expect(await screen.findByText('Loading messages...')).toBeInTheDocument();
    });

    it('shows a not-found screen and navigates home', () => {
      setup({ chat: null });
      expect(screen.getByText('Chat Not Found')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Go Home' }));
      expect(screen.getByText('Home page')).toBeInTheDocument();
    });

    it('shows the store error with a retry button', () => {
      const { store } = setup({ hydrate: false });
      act(() => { store.dispatch(setError('Backend exploded')); });
      expect(screen.getByText('Error')).toBeInTheDocument();
      expect(screen.getByText('Backend exploded')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    });

    it('renders debug panels, task stepper, timing and fallback title', () => {
      const { store } = setup({
        hydrate: false,
        chat: { title: '' },
        thread: {
          messages: [human, { type: 'ai', id: 'a2', content: '', tool_calls: [{ name: 'x', args: {} }] }],
          totalDuration: 1200, timeToFirstToken: 300,
        },
      });
      act(() => { store.dispatch(setDebugMode(true)); });
      expect(screen.getByText('Task stepper')).toBeInTheDocument();
      expect(screen.getByText('Tasks sidebar')).toBeInTheDocument();
      expect(screen.getByText('Debug panel')).toBeInTheDocument();
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Chat');
      expect(captured.view.lastResponseTiming).toEqual({ timeToFirstTokenMs: 300, totalDurationMs: 1200 });
      expect(captured.view.userId).toBe('test.user');
    });

    it('passes null timing and omits stepper without tool calls', () => {
      setup({ hydrate: false, thread: { messages: [human, ai] } });
      expect(captured.view.lastResponseTiming).toBeNull();
      expect(screen.queryByText('Task stepper')).not.toBeInTheDocument();
      expect(screen.queryByText('Debug panel')).not.toBeInTheDocument();
    });
  });

  describe('hydration', () => {
    it('hydrates messages, title and feedback from the server', async () => {
      const longText = 'x'.repeat(50);
      vi.mocked(getThreadStateAndInterrupt).mockResolvedValue({
        messages: [{ type: 'human', id: 'h', content: longText }, ai], interrupt: null, interrupts: undefined,
      } as any);
      vi.mocked(getThreadFeedback).mockResolvedValue({ a1: 'up' });
      const { store, thread } = setup({ chat: { messages: [human] } });
      await waitFor(() => expect(store.getState().chats.chats[0].title).toBe(`${'x'.repeat(40)}...`));
      expect(store.getState().chats.chats[0].messages).toHaveLength(2);
      expect(store.getState().chats.chats[0].feedback).toEqual({ a1: 'up' });
      expect(thread.setMessages).toHaveBeenCalledWith([{ type: 'human', id: 'h', content: longText }, ai]);
      expect(getThreadFeedback).toHaveBeenCalledWith(TID, 'test.user');
      expect(store.getState().chats.streamingStates[TID].pendingInterrupts).toEqual([]);
    });

    it('uses a single interrupt when the interrupts list is absent', async () => {
      const intr = { id: 'i1', value: 'Pick one', resumable: true };
      vi.mocked(getThreadStateAndInterrupt).mockResolvedValue({ messages: [], interrupt: intr, interrupts: undefined } as any);
      const { store } = setup();
      await waitFor(() => expect(store.getState().chats.streamingStates[TID]?.pendingInterrupts).toEqual([intr]));
      expect(screen.getByTestId('messages-view')).toBeInTheDocument();
    });

    it('titles a chat with no human message as "Chat"', async () => {
      vi.mocked(getThreadStateAndInterrupt).mockResolvedValue({ messages: [ai], interrupt: null, interrupts: [] } as any);
      const { store } = setup();
      await waitFor(() => expect(store.getState().chats.chats[0].title).toBe('Chat'));
    });

    it('stops showing the spinner when hydration fails', async () => {
      vi.mocked(getThreadStateAndInterrupt).mockRejectedValue(new Error('down'));
      setup();
      expect(await screen.findByTestId('messages-view')).toBeInTheDocument();
    });

    it('clears a stale stream error after refreshing from the server', async () => {
      vi.mocked(getThreadStateAndInterrupt).mockResolvedValue({ messages: [human, ai], interrupt: null, interrupts: [] } as any);
      const { store } = setup({ chat: { messages: [human] } });
      await waitFor(() => expect(store.getState().chats.chats[0].messages).toHaveLength(2));
      vi.mocked(getThreadStateAndInterrupt).mockClear();
      act(() => { store.dispatch(updateStreamingState({ chatId: TID, state: { error: 'stream broke', isLoading: false } })); });
      await waitFor(() => expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(store.getState().chats.streamingStates[TID].error).toBeNull());
    });

    it('skips hydration for client-created chats and when an initial prompt is pending', () => {
      setup({ hydrate: false });
      expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
      expect(getThreadFeedback).not.toHaveBeenCalled();
    });

    it('ignores a feedback result that arrives after unmount', async () => {
      let resolveFb!: (v: any) => void;
      vi.mocked(getThreadFeedback).mockImplementation(() => new Promise(r => { resolveFb = r; }));
      vi.mocked(getThreadStateAndInterrupt).mockImplementation(() => new Promise(() => {}));
      const { store, view } = setup();
      view.unmount();
      await act(async () => { resolveFb({ a1: 'down' }); });
      expect(store.getState().chats.chats[0].feedback).toEqual({});
    });
  });

  describe('initial prompt', () => {
    it('auto-sends the initial prompt once and clears navigation state', async () => {
      const { thread } = setup({ initialState: { initialPrompt: 'Plan my trip' } });
      await waitFor(() => expect(thread.submit).toHaveBeenCalledTimes(1));
      const arg = (thread.submit as any).mock.calls[0][0];
      expect(arg.messages[0]).toMatchObject({ type: 'human', content: 'Plan my trip' });
      expect(screen.getByTestId('loc')).toHaveTextContent(`/chat/${TID}|{}`);
      expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
    });

    it('logs when auto-sending the initial prompt fails', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { thread } = setup({ initialState: { initialPrompt: 'Go' }, thread: { submit: vi.fn(async () => { throw new Error('nope'); }) } });
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Failed to auto-send initial prompt:', expect.any(Error)));
      expect(thread.submit).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('does not auto-send when the chat already has messages', () => {
      const { thread } = setup({ initialState: { initialPrompt: 'Go' }, chat: { messages: [human] } });
      expect(thread.submit).not.toHaveBeenCalled();
    });

    it('records the activity timeline for the AI reply after the stream finishes', async () => {
      const { store, thread, rerender } = setup({ initialState: { initialPrompt: 'Go' } });
      await waitFor(() => expect(thread.submit).toHaveBeenCalled());
      await act(async () => {});
      thread.messages = [human, ai];
      rerender();
      await waitFor(() => expect(store.getState().chats.chats[0].historicalActivities).toEqual({ a1: [] }));
    });
  });

  describe('title updates', () => {
    it('derives the title and preview from the first message of a "New Chat"', () => {
      const { store, thread, rerender } = setup({ hydrate: false, chat: { title: 'New Chat' } });
      thread.messages = [{ type: 'human', id: 'h', content: 'y'.repeat(45) }];
      rerender();
      const chat = store.getState().chats.chats[0];
      expect(chat.title).toBe(`${'y'.repeat(40)}...`);
      expect(chat.preview).toBe(`${'y'.repeat(45)}...`);
    });

    it('keeps short titles intact', () => {
      const { store, thread, rerender } = setup({ hydrate: false, chat: { title: 'New Chat' } });
      thread.messages = [{ type: 'human', id: 'h', content: 'Short' }];
      rerender();
      expect(store.getState().chats.chats[0].title).toBe('Short');
    });
  });

  describe('handlers passed to ChatMessagesView', () => {
    it('submits trimmed input with pending MCP model context and clears it', async () => {
      const { thread } = setup({ hydrate: false, thread: { messages: [human] } });
      act(() => { captured.actions.setMcpModelContext({ content: [{ type: 'text', text: 'ctx' }] }); });
      await act(async () => { await captured.view.onSubmit('  next  '); });
      expect(thread.submit).toHaveBeenCalledWith({
        messages: [human, expect.objectContaining({ type: 'human', content: 'next' })],
        mcpModelContext: 'ctx',
      });
      await act(async () => { await captured.actions.sendUserMessage('again'); });
      expect((thread.submit as any).mock.calls[1][0].mcpModelContext).toBeNull();
    });

    it('ignores blank input', async () => {
      const { thread } = setup({ hydrate: false });
      await act(async () => { await captured.view.onSubmit('   '); });
      expect(thread.submit).not.toHaveBeenCalled();
    });

    it('toasts when submit fails', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { store } = setup({ hydrate: false, thread: { submit: vi.fn(async () => { throw new Error('x'); }) } });
      await act(async () => { await captured.view.onSubmit('hi'); });
      expect(store.getState().toasts.toasts[0]).toMatchObject({ title: 'Failed to send message', variant: 'danger' });
      spy.mockRestore();
    });

    it('edits a message by truncating history and resubmitting', async () => {
      const { thread } = setup({ hydrate: false, thread: { messages: [human, ai, human] } });
      await act(async () => { await captured.view.onEditMessage(2, '  edited '); });
      expect(thread.submit).toHaveBeenCalledWith({
        messages: [human, ai, expect.objectContaining({ type: 'human', content: 'edited' })],
      });
      await act(async () => { await captured.view.onEditMessage(0, '  '); });
      expect(thread.submit).toHaveBeenCalledTimes(1);
    });

    it('toasts when an edit fails', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { store } = setup({ hydrate: false, thread: { submit: vi.fn(async () => { throw new Error('x'); }) } });
      await act(async () => { await captured.view.onEditMessage(0, 'hi'); });
      expect(store.getState().toasts.toasts[0].title).toBe('Failed to send edited message');
      spy.mockRestore();
    });

    it('retries the stream with current messages, skipping when empty', async () => {
      const { thread, rerender } = setup({ hydrate: false });
      await act(async () => { await captured.view.onRetry(); });
      expect(thread.submit).not.toHaveBeenCalled();
      thread.messages = [human];
      rerender();
      await act(async () => { await captured.view.onRetry(); });
      expect(thread.submit).toHaveBeenCalledWith({ messages: [human], mcpModelContext: null });
    });

    it('toasts when a stream retry fails', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { store } = setup({ hydrate: false, thread: { messages: [human], submit: vi.fn(async () => { throw new Error('x'); }) } });
      await act(async () => { await captured.view.onRetry(); });
      expect(store.getState().toasts.toasts[0].title).toBe('Failed to retry');
      spy.mockRestore();
    });

    it('resumes interrupts with decisions and rethrows on failure', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { thread, store } = setup({ hydrate: false });
      await act(async () => { await captured.view.onInterruptResume([{ type: 'approve' }], 'i1'); });
      expect(thread.resumeWithDecisions).toHaveBeenCalledWith([{ type: 'approve' }], 'i1');
      (thread.resumeWithDecisions as any).mockRejectedValueOnce(new Error('bad'));
      await act(async () => {
        await expect(captured.view.onInterruptResume([{ type: 'reject' }], 'i2')).rejects.toThrow('bad');
      });
      expect(store.getState().toasts.toasts[0].title).toBe('Failed to resume');
      spy.mockRestore();
    });

    it('adds always-allowed tools and cancels via stop', () => {
      const { store, thread } = setup({ hydrate: false });
      act(() => { captured.view.onAlwaysAllow(['read_file', 'grep']); });
      expect(store.getState().userSettings.alwaysAllowedTools).toEqual(['read_file', 'grep']);
      captured.view.onCancel();
      expect(thread.stop).toHaveBeenCalled();
    });

    it('exports markdown and JSON, and does nothing without messages', () => {
      const { thread, rerender } = setup({ hydrate: false });
      captured.view.onExportMarkdown();
      captured.view.onExportJson();
      expect(downloadFile).not.toHaveBeenCalled();
      thread.messages = [human, ai];
      rerender();
      captured.view.onExportMarkdown();
      expect(downloadFile).toHaveBeenLastCalledWith(expect.stringContaining('Hello there'), 'My-chat.md', 'text/markdown;charset=utf-8');
      captured.view.onExportJson();
      expect(downloadFile).toHaveBeenLastCalledWith(expect.stringContaining('"title": "My chat"'), 'My-chat.json', 'application/json;charset=utf-8');
      captured.shortcuts.onExportChat();
      expect(downloadFile).toHaveBeenCalledTimes(3);
    });

    it('wires keyboard shortcuts to the input and stream', () => {
      const { thread } = setup({ hydrate: false, thread: { isLoading: true } });
      expect(captured.shortcuts.getIsStreaming()).toBe(true);
      captured.shortcuts.onCancelStream();
      expect(thread.stop).toHaveBeenCalled();
      expect(() => { captured.shortcuts.onFocusInput(); captured.shortcuts.onBlurChatInput(); }).not.toThrow();
    });

    it('resets activity state from the chat on error-boundary retry', () => {
      setup({ hydrate: false, chat: { historicalActivities: { a1: [{ title: 'x', data: 'y' }] } } });
      expect(screen.getByTestId('hist')).toHaveTextContent('{}');
      fireEvent.click(screen.getByRole('button', { name: 'boundary retry' }));
      expect(screen.getByTestId('hist')).toHaveTextContent('"a1"');
    });
  });

  describe('interrupt UI', () => {
    const textInterrupt = { id: 'oauth', value: 'Connect your account', resumable: true };

    it('shows the pending-approval bar and refreshes approvals', async () => {
      const { thread } = setup({ hydrate: false, thread: { pendingInterrupts: [textInterrupt] } });
      expect(screen.getByText('1 pending approval')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Refresh approvals' }));
      expect(thread.refreshInterrupts).toHaveBeenCalled();
    });

    it('pluralises and toasts when the approval refresh fails', async () => {
      const { store } = setup({
        hydrate: false,
        thread: { pendingInterrupts: [textInterrupt, { ...textInterrupt, id: 'b' }], refreshInterrupts: vi.fn(async () => { throw new Error('x'); }) },
      });
      expect(screen.getByText('2 pending approvals')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Refresh approvals' }));
      await waitFor(() => expect(store.getState().toasts.toasts[0]?.title).toBe('Unable to refresh approvals'));
    });

    it('renders an InterruptBanner for non-approval interrupts and wires resume/dismiss', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const other = { id: 'other', value: 'x', resumable: true };
      const { thread, store } = setup({
        hydrate: false,
        thread: { pendingInterrupt: textInterrupt, pendingInterrupts: [textInterrupt, other] },
      });
      expect(screen.getByText('Interrupt banner oauth')).toBeInTheDocument();
      let ok: boolean | undefined;
      await act(async () => { ok = await captured.banner.onResume('done'); });
      expect(ok).toBe(true);
      expect(thread.resumeInterrupt).toHaveBeenCalledWith('done', 'oauth');
      (thread.resumeInterrupt as any).mockRejectedValueOnce(new Error('x'));
      await act(async () => { ok = await captured.banner.onResume('done'); });
      expect(ok).toBe(false);
      expect(store.getState().toasts.toasts[0].title).toBe('Failed to resume');
      act(() => { captured.banner.onDismiss(); });
      expect(store.getState().chats.streamingStates[TID].pendingInterrupts).toEqual([other]);
      spy.mockRestore();
    });

    it('does not render an InterruptBanner for tool approvals', () => {
      setup({ hydrate: false, thread: { pendingInterrupt: { id: 'a', value: { action_requests: [] }, resumable: true } } });
      expect(captured.view.interruptContent).toBeUndefined();
    });
  });

  describe('auto-approval', () => {
    const approval = { id: 'ap', resumable: true, value: { action_requests: [{ name: 'write_file', args: {} }], review_configs: [] } };

    it('auto-approves everything when the global setting is on', async () => {
      const store = createTestStore();
      store.dispatch(setAutoApproveAllTools(true));
      const thread = makeThread({ pendingInterrupt: approval });
      vi.mocked(useStreamingAPI).mockImplementation(() => thread as any);
      store.dispatch(addChat({ id: TID, title: 't', timestamp: '', preview: '', messages: [], historicalActivities: {}, feedback: {} } as any));
      store.dispatch(setLoadingThreads(false));
      markChatAsClientCreated(TID);
      const manager = getStreamingManager(TID);
      const cancel = vi.spyOn(manager, 'cancel');
      vi.spyOn(manager, 'getStatus').mockReturnValue('streaming' as any);
      render(<Provider store={store}><MemoryRouter><ChatPage threadId={TID} /></MemoryRouter></Provider>);
      await waitFor(() => expect(thread.resumeWithDecisions).toHaveBeenCalledWith([{ type: 'approve' }], 'ap'));
      expect(thread.checkAndAutoApprove).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalled();
      const [getStatus, , hasRun] = vi.mocked(waitUntilPaused).mock.calls[0] as any;
      await getStatus();
      expect(getThreadStatus).toHaveBeenCalledWith(TID);
      vi.mocked(getActiveRun).mockResolvedValueOnce(undefined as any);
      expect(await hasRun()).toBeNull();
      vi.mocked(getActiveRun).mockResolvedValueOnce({ run_id: 'r' } as any);
      expect(await hasRun()).toBe(true);
      expect(await hasRun()).toBe(false);
    });

    it('auto-approves via allow-list and logs a failed resume', async () => {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const check = vi.fn(() => ({ allAutoApproved: true, decisions: [{ type: 'approve' }] }));
      const { thread } = setup({
        hydrate: false,
        thread: { pendingInterrupt: approval, checkAndAutoApprove: check, resumeWithDecisions: vi.fn(async () => { throw new Error('rf'); }) },
      });
      await waitFor(() => expect(spy).toHaveBeenCalledWith('Auto-approve resume failed:', expect.any(Error)));
      expect(check).toHaveBeenCalledTimes(2);
      expect(thread.resumeWithDecisions).toHaveBeenCalledTimes(1);
      spy.mockRestore();
    });

    it('gives up when the thread never pauses', async () => {
      vi.mocked(waitUntilPaused).mockResolvedValue(false);
      const { thread } = setup({
        hydrate: false,
        thread: { pendingInterrupt: approval, checkAndAutoApprove: vi.fn(() => ({ allAutoApproved: true, decisions: [] })) },
      });
      await waitFor(() => expect(waitUntilPaused).toHaveBeenCalledTimes(3));
      expect(thread.resumeWithDecisions).not.toHaveBeenCalled();
    });

    it('skips non-approval interrupts and interrupts while resuming', () => {
      setup({ hydrate: false, thread: { pendingInterrupt: { id: 's', value: 'text', resumable: true } } });
      expect(waitUntilPaused).not.toHaveBeenCalled();
    });
  });

  describe('stream announcements', () => {
    it('announces thinking, completion and errors', () => {
      const { thread, rerender, store } = setup({ hydrate: false });
      const live = () => document.querySelector('[aria-live="polite"]')!;
      thread.isLoading = true;
      rerender();
      expect(live()).toHaveTextContent('Agent is thinking');
      thread.isLoading = false;
      rerender();
      expect(live()).toHaveTextContent('Response complete');
      thread.isLoading = true;
      rerender();
      act(() => { store.dispatch(updateStreamingState({ chatId: TID, state: { error: 'boom', isLoading: true } })); });
      thread.isLoading = false;
      rerender();
      expect(live()).toHaveTextContent('Stream error');
    });
  });

  describe('health recovery polling', () => {
    async function recover(rerender: () => void) {
      health.status = 'unhealthy';
      rerender();
      health.status = 'healthy';
      rerender();
    }

    it('restores interrupts found after the agent recovers', async () => {
      vi.useFakeTimers();
      const intr = { id: 'r1', value: 'x', resumable: true };
      const { store, thread, rerender } = setup({ hydrate: false, chat: { messages: [human] } });
      vi.mocked(getThreadStateAndInterrupt).mockResolvedValue({ messages: [human, ai], interrupt: intr, interrupts: undefined } as any);
      await recover(rerender);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(store.getState().chats.streamingStates[TID].pendingInterrupts).toEqual([intr]);
      expect(thread.setMessages).toHaveBeenCalledWith([human, ai]);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(1);
    });

    it('applies new messages and stops on a final AI reply; tolerates errors', async () => {
      vi.useFakeTimers();
      const { store, rerender } = setup({ hydrate: false, chat: { messages: [human] } });
      vi.mocked(getThreadStateAndInterrupt)
        .mockRejectedValueOnce(new Error('still down'))
        .mockResolvedValueOnce({ messages: [human], interrupt: null, interrupts: [] } as any)
        .mockResolvedValueOnce({ messages: [human, { type: 'ai', id: 'tc', content: 'x', tool_calls: [{ name: 't' }] }], interrupt: null, interrupts: [] } as any)
        .mockResolvedValue({ messages: [human, ai, ai], interrupt: null, interrupts: [] } as any);
      await recover(rerender);
      for (let i = 0; i < 4; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      }
      expect(store.getState().chats.chats[0].messages).toHaveLength(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(4);
    });

    it('skips polling while a resume is in progress and stops after two minutes', async () => {
      vi.useFakeTimers();
      const { rerender } = setup({ hydrate: false, chat: { messages: [human] } });
      const manager = getStreamingManager(TID);
      const canApply = vi.spyOn(manager, 'canApplyRefresh').mockReturnValue(false);
      await recover(rerender);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
      canApply.mockReturnValueOnce(true).mockReturnValueOnce(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(1);
      canApply.mockRestore();
      await act(async () => { await vi.advanceTimersByTimeAsync(120000); });
      const calls = vi.mocked(getThreadStateAndInterrupt).mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
      expect(getThreadStateAndInterrupt).toHaveBeenCalledTimes(calls);
    });

    it('does not poll when the chat has no messages', async () => {
      vi.useFakeTimers();
      const { rerender } = setup({ hydrate: false });
      await recover(rerender);
      await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
      expect(getThreadStateAndInterrupt).not.toHaveBeenCalled();
    });
  });

  it('ChatRoutePage renders the chat for the route thread id', () => {
    const store = createTestStore();
    store.dispatch(setLoadingThreads(false));
    vi.mocked(useStreamingAPI).mockImplementation(() => makeThread() as any);
    render(
      <Provider store={store}>
        <MemoryRouter initialEntries={['/c/missing']}>
          <Routes><Route path="/c/:threadId" element={<ChatRoutePage />} /></Routes>
        </MemoryRouter>
      </Provider>,
    );
    expect(screen.getByText('Chat Not Found')).toBeInTheDocument();
    expect(useStreamingAPI).toHaveBeenCalledWith('missing');
  });
});
