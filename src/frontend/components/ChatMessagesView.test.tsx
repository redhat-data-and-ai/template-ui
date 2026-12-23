import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import type { Message } from '@langchain/langgraph-sdk';
import { ChatMessagesView, buildTurnSegments } from './ChatMessagesView';
import chatsReducer from '../redux/slices/chats';
import configReducer from '../redux/slices/config';
import personalizationReducer from '../redux/slices/personalization';
import toastsReducer from '../redux/slices/toasts';
import userSettingsReducer from '../redux/slices/userSettings';
import projectsReducer from '../redux/slices/projects';

// ── Store factory ─────────────────────────────────────────────────────────────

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

// ── Fixtures ──────────────────────────────────────────────────────────────────

const HUMAN_MESSAGE = {
  type: 'human',
  content: 'Hello agent',
  id: 'msg-human-1',
} as unknown as Message;

function makeBaseProps(overrides: Record<string, unknown> = {}) {
  return {
    messages: [HUMAN_MESSAGE],
    isLoading: false,
    pendingInterrupts: [],
    scrollAreaRef: React.createRef<HTMLDivElement>(),
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    liveActivityEvents: [] as any[],
    historicalActivities: {} as Record<string, any[]>,
    chatId: 'test-chat',
    traceId: null,
    ...overrides,
  };
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('ChatMessagesView — thoughts', () => {
  it('does not render an image inside a thought', () => {
    const store = makeStore();
    const message = {
      type: 'ai',
      id: 'ai-1',
      content: 'Answer',
      thinking: 'See this ![x](https://evil.test/a.png)',
    } as unknown as Message;
    const { container } = render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [HUMAN_MESSAGE, message] })} />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Thought process/ }));
    expect(screen.getByText(/See this/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });
});

describe('ChatMessagesView — MCP authentication labels', () => {
  it.each([
    ['pending', undefined, undefined, 'MCP authentication', 'animate-spin'],
    ['successful', 'success', 'Successfully connected', 'MCP connected', 'text-emerald-500'],
    ['failed', 'error', 'Connection failed', 'MCP authentication failed', 'text-red-500'],
    ['cancelled', 'cancelled', '', 'MCP authentication failed', 'text-red-500'],
  ])('renders the %s auth state in the transcript and live progress', (_state, status, content, label, iconClass) => {
    const authName = 'mcp__jira_mcp_auth';
    const regularName = 'jira_list_issues';
    const message = {
      type: 'ai',
      id: 'ai-auth',
      content: '',
      tool_calls: [
        { id: 'auth-call', name: authName, args: {}, status, content },
        { id: 'regular-call', name: regularName, args: {} },
      ],
    } as unknown as Message;
    const store = makeStore();

    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [HUMAN_MESSAGE, message], isLoading: true })} />
      </Provider>,
    );

    const transcript = screen.getByRole('article', { name: 'Message from assistant' });
    const progress = screen.getByRole('status');
    const authCard = within(transcript).getByRole('button', { name: `Expand tool call: ${label}` });
    expect(within(authCard).getByText(label)).toBeInTheDocument();
    expect(authCard.querySelector(`svg.${iconClass}`)).toBeInTheDocument();
    expect(within(progress).getByText(label)).toBeInTheDocument();
    expect(within(transcript).getByText(regularName)).toBeInTheDocument();
    expect(within(progress).getByText(regularName)).toBeInTheDocument();
    expect(screen.queryByText(authName)).not.toBeInTheDocument();

    fireEvent.click(authCard);
    expect(authCard).toHaveAttribute('aria-expanded', 'true');
    expect(within(transcript).getByText(authName)).toBeInTheDocument();
    expect(within(progress).queryByText(authName)).not.toBeInTheDocument();
  });
});

describe('ChatMessagesView — errorMessage prop', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders actual error text when errorMessage is provided', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({ errorMessage: 'Model configuration is invalid' })}
        />
      </Provider>,
    );

    // showNoResponse has a 1500ms delay before rendering
    act(() => { vi.advanceTimersByTime(2000); });

    expect(screen.getByText('The agent encountered an error:')).toBeInTheDocument();
    expect(screen.getByText('Model configuration is invalid')).toBeInTheDocument();
  });

  it('shows generic fallback when errorMessage is not provided', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps()} />
      </Provider>,
    );

    act(() => { vi.advanceTimersByTime(2000); });

    expect(
      screen.getByText("The agent didn\u0027t respond. This could be a temporary issue."),
    ).toBeInTheDocument();
  });

  it('shows generic fallback when errorMessage is null', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ errorMessage: null })} />
      </Provider>,
    );

    act(() => { vi.advanceTimersByTime(2000); });

    expect(
      screen.getByText("The agent didn\u0027t respond. This could be a temporary issue."),
    ).toBeInTheDocument();
  });

  it('renders error when last message is AI (partial response before error)', () => {
    const store = makeStore();
    const AI_MESSAGE = {
      type: 'ai',
      content: 'Partial response...',
      id: 'msg-ai-1',
      tool_calls: [],
    } as unknown as Message;

    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({
            messages: [HUMAN_MESSAGE, AI_MESSAGE],
            errorMessage: 'Model configuration is invalid',
          })}
        />
      </Provider>,
    );

    // No delay needed — the standalone error block renders immediately
    expect(screen.getByText('The agent encountered an error:')).toBeInTheDocument();
    expect(screen.getByText('Model configuration is invalid')).toBeInTheDocument();
  });

  it('does not render standalone error block while loading', () => {
    const store = makeStore();
    const AI_MESSAGE = {
      type: 'ai',
      content: 'Partial response...',
      id: 'msg-ai-2',
      tool_calls: [],
    } as unknown as Message;

    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({
            messages: [HUMAN_MESSAGE, AI_MESSAGE],
            isLoading: true,
            errorMessage: 'Some error',
          })}
        />
      </Provider>,
    );

    expect(screen.queryByText('The agent encountered an error:')).not.toBeInTheDocument();
  });

  it('does not render error block while loading', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({ isLoading: true, errorMessage: 'Some error' })}
        />
      </Provider>,
    );

    act(() => { vi.advanceTimersByTime(2000); });

    expect(screen.queryByText('The agent encountered an error:')).not.toBeInTheDocument();
    expect(screen.queryByText('Some error')).not.toBeInTheDocument();
  });
});


describe('ChatMessagesView — explicit interrupt ownership', () => {
  it('renders subagent tool approval without a matching parent tool call and removes it when resolved', () => {
    const onResume = vi.fn();
    const store = makeStore();
    const message = { type: 'ai', id: 'parent', content: '', tool_calls: [
      { id: 'task', name: 'task', args: { subagent_type: 'researcher' } },
    ] } as unknown as Message;
    const interrupt = { id: 'inner', resumable: true, value: {
      action_requests: [{ name: 'lookup_records', args: { query: 'example' } }], review_configs: [],
    } };
    const props = makeBaseProps({ messages: [message], pendingInterrupts: [interrupt], onInterruptResume: onResume });
    const { rerender } = render(<Provider store={store}><ChatMessagesView {...props} /></Provider>);
    expect(screen.getAllByRole('button', { name: /^Approve/ })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    expect(onResume).toHaveBeenCalledExactlyOnceWith([{ type: 'approve' }], 'inner');
    rerender(<Provider store={store}><ChatMessagesView {...props} pendingInterrupts={[]} /></Provider>);
    expect(screen.queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
  });

  it('puts a subagent tool approval inside that subagent card', () => {
    const onResume = vi.fn();
    const message = { type: 'ai', id: 'parent', content: '', tool_calls: [{
      id: 'task', name: 'task', args: { subagent_type: 'researcher' },
      transcript: [{ id: 'sub-1', tool_calls: [{ id: 'lookup-1', name: 'lookup_records', args: { query: 'example' } }] }],
    }] } as unknown as Message;
    const interrupt = { id: 'inner', resumable: true, value: {
      action_requests: [{ name: 'lookup_records', args: { query: 'example' } }], review_configs: [],
    } };
    const { container } = render(<Provider store={makeStore()}><ChatMessagesView {...makeBaseProps({
      messages: [message], pendingInterrupts: [interrupt], onInterruptResume: onResume,
    })} /></Provider>);
    const card = screen.getByRole('button', { name: /researcher/i }).closest('.shadow-card') as HTMLElement;
    const approve = within(card).getByRole('button', { name: /^Approve/ });
    expect(screen.getAllByRole('button', { name: /^Approve/ })).toHaveLength(1);
    expect(container.querySelectorAll('[data-interrupt-id="inner"]')).toHaveLength(0);
    fireEvent.click(approve);
    expect(onResume).toHaveBeenCalledExactlyOnceWith([{ type: 'approve' }], 'inner');
  });

  it('puts an unmatched subagent approval inside the one working card', () => {
    const message = { type: 'ai', id: 'parent', content: '', tool_calls: [{
      id: 'task', name: 'task', args: { subagent_type: 'initiative-scoring' },
      transcript: [{ id: 'sub-1', tool_calls: [{ id: 'sql-1', name: 'execute_sql', args: { sql: 'select 1' } }] }],
    }] } as unknown as Message;
    const interrupt = { id: 'inner', resumable: true, value: {
      action_requests: [{ name: 'execute_sql', args: { sql: 'select distinct region' } }], review_configs: [],
    } };
    render(<Provider store={makeStore()}><ChatMessagesView {...makeBaseProps({
      messages: [message], pendingInterrupts: [interrupt], onInterruptResume: vi.fn(),
    })} /></Provider>);
    const card = screen.getByRole('button', { name: /initiative-scoring/i }).closest('.shadow-card') as HTMLElement;
    expect(within(card).getByRole('button', { name: /^Approve/ })).toBeInTheDocument();
    expect(within(card).getByText(/select distinct region/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Approve/ })).toHaveLength(1);
  });

  it('keeps an approval under the conversation when two subagent cards match', () => {
    const tool = { name: 'lookup_records', args: { query: 'example' } };
    const message = { type: 'ai', id: 'parent', content: '', tool_calls: [
      { id: 'task-a', name: 'task', args: { subagent_type: 'researcher' }, transcript: [{ id: 'a', tool_calls: [{ ...tool, id: 'lookup-a' }] }] },
      { id: 'task-b', name: 'task', args: { subagent_type: 'analyst' }, transcript: [{ id: 'b', tool_calls: [{ ...tool, id: 'lookup-b' }] }] },
    ] } as unknown as Message;
    const interrupt = { id: 'inner', resumable: true, value: {
      action_requests: [{ name: 'lookup_records', args: { query: 'example' } }], review_configs: [],
    } };
    render(<Provider store={makeStore()}><ChatMessagesView {...makeBaseProps({
      messages: [message], pendingInterrupts: [interrupt], onInterruptResume: vi.fn(),
    })} /></Provider>);
    for (const name of [/researcher/i, /analyst/i]) {
      const card = screen.getByRole('button', { name }).closest('.shadow-card') as HTMLElement;
      expect(within(card).queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
    }
    expect(screen.getAllByRole('button', { name: /^Approve/ })).toHaveLength(1);
  });

  it('submits the owning ID for identical tool names with different arguments', () => {
    const onResume=vi.fn();
    const a={id:'a',resumable:true,value:{action_requests:[{name:'same_tool',args:{target:'A'}}],review_configs:[]}};
    const b={id:'b',resumable:true,value:{action_requests:[{name:'same_tool',args:{target:'B'}}],review_configs:[]}};
    const message={type:'ai',id:'m1',content:'',tool_calls:[{id:'tc-a',name:'same_tool',args:{target:'A'}},{id:'tc-b',name:'same_tool',args:{target:'B'}}]} as unknown as Message;
    const {container}=render(<Provider store={makeStore()}><ChatMessagesView {...makeBaseProps({messages:[message],pendingInterrupts:[a,b],onInterruptResume:onResume})}/></Provider>);
    expect(screen.getAllByRole('button',{name:/^Approve/})).toHaveLength(2);
    const cardB=container.querySelector('[data-interrupt-id="b"]')!;
    expect(cardB.textContent).toContain('"target": "B"');
    fireEvent.click(within(cardB as HTMLElement).getByRole('button',{name:/^Approve/}));
    expect(onResume).toHaveBeenCalledTimes(1);
    expect(onResume).toHaveBeenCalledWith([{type:'approve'}],'b');
    expect(container.querySelector('[data-interrupt-id="a"]')?.textContent).toContain('"target": "A"');
  });

  it('keeps ambiguous identical tool calls separate from their exact approval request', () => {
    const onResume = vi.fn();
    const message = { type: 'ai', id: 'm', content: '', tool_calls: [
      { id: 'first', name: 'write_file', args: { file_path: '/hi.txt', content: 'hi' } },
      { id: 'second', name: 'write_file', args: { file_path: '/hi.txt', content: 'hi' } },
    ] } as unknown as Message;
    const interrupt = { id: 'owner', resumable: true, value: {
      action_requests: [{ name: 'write_file', args: { content: 'hi', file_path: '/hi.txt' } }], review_configs: [],
    } };
    const { container } = render(<Provider store={makeStore()}><ChatMessagesView {...makeBaseProps({
      messages: [message], pendingInterrupts: [interrupt], onInterruptResume: onResume,
    })}/></Provider>);
    expect(screen.getAllByRole('button', { name: /^Approve/ })).toHaveLength(1);
    const card = container.querySelector('[data-interrupt-id="owner"]') as HTMLElement;
    expect(within(card).getByText('Arguments')).toBeVisible();
    expect(card).toHaveTextContent('/hi.txt');
    fireEvent.click(within(card).getByRole('button', { name: /^Approve/ }));
    expect(onResume).toHaveBeenCalledExactlyOnceWith([{ type: 'approve' }], 'owner');
  });

  it('does not create a second tool card when its result arrives before resume ends', () => {
    const onResume = vi.fn(() => new Promise<void>(() => {}));
    const message = { type: 'ai', id: 'write', content: '', tool_calls: [
      { id: 'call-write', name: 'write_file', args: { file_path: '/hi.txt', content: 'hi' } },
    ] } as unknown as Message;
    const interrupt = { id: 'write-approval', resumable: true, value: {
      action_requests: [{ name: 'write_file', args: { content: 'hi', file_path: '/hi.txt' } }], review_configs: [],
    } };
    const props = makeBaseProps({ messages: [message], pendingInterrupts: [interrupt], onInterruptResume: onResume });
    const store = makeStore();
    const { rerender } = render(<Provider store={store}><ChatMessagesView {...props}/></Provider>);
    fireEvent.click(screen.getByRole('button', { name: /^Approve/ }));
    const completed = { ...message, tool_calls: [{ ...message.tool_calls![0], content: 'Successfully wrote /hi.txt' }] } as Message;
    rerender(<Provider store={store}><ChatMessagesView {...props} messages={[completed]} isResuming /></Provider>);
    expect(screen.getAllByText('write_file', { exact: true })).toHaveLength(1);
    expect(screen.queryByText('Waiting...')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Approve/ })).not.toBeInTheDocument();
  });

  it('explains the disabled controls only while another approval is resuming', () => {
    const store = makeStore();
    const interrupt = { id: 'pending', resumable: true, value: {
      action_requests: [{ name: 'write_file', args: { file_path: '/tmp/waiting.txt' } }], review_configs: [],
    } };
    const props = makeBaseProps({ pendingInterrupts: [interrupt], onInterruptResume: vi.fn(), isApprovalBusy: true });
    const { rerender } = render(<Provider store={store}><ChatMessagesView {...props} /></Provider>);
    const message = 'Waiting for the current approval to finish…';
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    rerender(<Provider store={store}><ChatMessagesView {...props} isResuming /></Provider>);
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeDisabled();
    const current = { id: 'current', resumable: true, value: {
      action_requests: [{ name: 'read_file', args: { file_path: '/tmp/current.txt' } }], review_configs: [],
    } };
    rerender(<Provider store={store}><ChatMessagesView {...props} pendingInterrupts={[current, interrupt]} isResuming resumingInterruptId="current" /></Provider>);
    expect(screen.getByText(message)).toBeVisible();
    rerender(<Provider store={store}><ChatMessagesView {...props} isApprovalBusy={false} /></Provider>);
    expect(screen.queryByText(message)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Approve/ })).toBeEnabled();
  });

  it('keeps multi-action controls disabled until the interrupt stream is idle', () => {
    const onResume=vi.fn();
    const interrupt={id:'a',resumable:true,value:{action_requests:[{name:'tool1',args:{}},{name:'tool2',args:{}}],review_configs:[]}};
    const store=makeStore();
    const props=makeBaseProps({pendingInterrupts:[interrupt],onInterruptResume:onResume,isLoading:true,isApprovalBusy:true});
    const {rerender}=render(<Provider store={store}><ChatMessagesView {...props}/></Provider>);
    const buttons=screen.getAllByRole('button',{name:/^Approve/});
    buttons.forEach(button=>{expect(button).toBeDisabled();fireEvent.click(button);});
    expect(onResume).not.toHaveBeenCalled();
    rerender(<Provider store={store}><ChatMessagesView {...props} isApprovalBusy={false}/></Provider>);
    screen.getAllByRole('button',{name:/^Approve/}).forEach(button=>fireEvent.click(button));
    expect(onResume).toHaveBeenCalledWith([{type:'approve'},{type:'approve'}],'a');
  });
});

describe('ChatMessagesView — clarifying question placement', () => {
  const question = <div>Which month?</div>;
  const questionInterrupt = {
    id: 'q1',
    resumable: true,
    value: { type: 'user_question', question: 'Which month?' },
  };
  const runningSubagent = {
    id: 'call-flights',
    name: 'task',
    args: { subagent_type: 'analyst', description: 'Find flights' },
  };

  it('shows the question when the running subagent is on a later assistant message', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({
            interruptContent: question,
            pendingInterrupts: [questionInterrupt],
            messages: [
              HUMAN_MESSAGE,
              { type: 'ai', id: 'ai-1', content: 'Looking now.' },
              { type: 'ai', id: 'ai-2', content: '', tool_calls: [runningSubagent] },
            ],
          })}
        />
      </Provider>,
    );

    const reply = screen.getAllByRole('article')[1];
    expect(reply).toHaveTextContent('Which month?');
  });

  it('shows the question when the running subagent is on the rendered assistant message', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({
            interruptContent: question,
            pendingInterrupts: [questionInterrupt],
            messages: [
              HUMAN_MESSAGE,
              { type: 'ai', id: 'ai-1', content: '', tool_calls: [runningSubagent] },
            ],
          })}
        />
      </Provider>,
    );

    const reply = screen.getAllByRole('article')[1];
    expect(reply).toHaveTextContent('Which month?');
  });

  it('keeps a login prompt under the reply', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({
            interruptContent: <div>Sign in to continue</div>,
            pendingInterrupts: [{ id: 'auth', resumable: true, value: { type: 'mcp_auth_required' } }],
            messages: [
              HUMAN_MESSAGE,
              { type: 'ai', id: 'ai-1', content: '', tool_calls: [runningSubagent] },
            ],
          })}
        />
      </Provider>,
    );

    const reply = screen.getAllByRole('article')[1];
    expect(reply).not.toHaveTextContent('Sign in to continue');
    expect(screen.getByText('Sign in to continue')).toBeInTheDocument();
  });

  it('does not put a new question inside a cancelled subagent card', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({
            interruptContent: question,
            pendingInterrupts: [questionInterrupt],
            messages: [
              { type: 'human', id: 'h-old', content: 'Find flights' },
              {
                type: 'ai',
                id: 'ai-old',
                content: '',
                tool_calls: [{ ...runningSubagent, content: '', status: 'cancelled' }],
              },
              { type: 'human', id: 'h-new', content: 'What about hotels?' },
              { type: 'ai', id: 'ai-new', content: 'Checking.' },
            ],
          })}
        />
      </Provider>,
    );

    const oldReply = screen.getAllByRole('article')[1];
    expect(oldReply).not.toHaveTextContent('Which month?');
    expect(screen.getByText('Which month?')).toBeInTheDocument();
  });

  it('does not show the automatic stand-in as the user answer', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView
          {...makeBaseProps({
            messages: [
              HUMAN_MESSAGE,
              {
                type: 'ai',
                id: 'ai-1',
                content: '',
                tool_calls: [
                  {
                    id: 'ask-1',
                    name: 'clarify',
                    args: { question: 'Which month?' },
                    content: 'No preference. Continue with the most reasonable choice.',
                  },
                  {
                    id: 'ask-2',
                    name: 'clarify',
                    args: { question: 'Which units?' },
                    content: 'kg',
                  },
                ],
              },
            ],
          })}
        />
      </Provider>,
    );

    expect(screen.queryByText('No preference. Continue with the most reasonable choice.')).not.toBeInTheDocument();
    expect(screen.getByText('kg')).toBeInTheDocument();
  });
});

describe('buildTurnSegments', () => {
  it('keeps the thought when a later tool update has none', () => {
    const messages = [
      {
        type: 'ai',
        id: 'm1',
        content: '',
        tool_calls: [{
          id: 'task-1',
          name: 'task',
          args: { subagent_type: 'initiative-scoring' },
          transcript: [{ id: 'note', thinking: 'Let me look', content: 'Checking' }],
        }],
      },
      {
        type: 'ai',
        id: 'm2',
        content: '',
        tool_calls: [{
          id: 'task-1',
          name: 'task',
          args: { subagent_type: 'initiative-scoring' },
          transcript: [{ id: 'note', content: 'Checking', tool_calls: [{ id: 'sql-1', name: 'execute_sql' }] }],
        }],
      },
    ] as Message[];

    const tools = buildTurnSegments(messages).flatMap((segment) => (
      segment.type === 'thought' ? segment.items.flatMap((item) => item.kind === 'tools' ? item.tools : []) : []
    ));
    const transcript = tools[0]?.transcript as Array<{ thinking?: string; tool_calls?: unknown[] }>;

    expect(transcript[0].thinking).toBe('Let me look');
    expect(transcript[0].tool_calls).toHaveLength(1);
  });
});
