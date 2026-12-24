import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, within } from '@testing-library/react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import type { Message } from '@langchain/langgraph-sdk';
import { ChatMessagesView } from './ChatMessagesView';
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

describe('ChatMessagesView — citations for one question', () => {
  it('shows an older answer when its Citations button is clicked', () => {
    const store = makeStore();
    const chunk = (fileId: string, title: string, data: string) => {
      const chunkId = `pipelines/${fileId}.pdf#1`;
      return {
        type: 'ai',
        id: `ai-${fileId}`,
        content: 'Answer',
        tool_calls: [
          {
            name: 'search',
            content: `Found 1 chunks for query in pipeline "docs":\n${JSON.stringify([{
              file_id: fileId,
              chunk_id: chunkId,
              chunk_text: title,
              regions: [{ pageNo: 6 }],
            }])}\n`,
          },
          {
            name: 'page-image',
            citation: {
              _meta: { 'example.com/type': 'citation' },
              content: [
                { type: 'text', text: `Citation for chunk "${chunkId}"` },
                { type: 'image', data, mimeType: 'image/png' },
              ],
            },
          },
        ],
      } as unknown as Message;
    };
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [
          { type: 'human', id: 'q1', content: 'What is the RHEL plan?' } as unknown as Message,
          chunk('doc-1', 'First document', 'first-picture'),
          { type: 'human', id: 'q2', content: 'What about edge?' } as unknown as Message,
          chunk('doc-2', 'Second document', 'second-picture'),
        ] })} />
      </Provider>,
    );
    const rail = screen.getByRole('complementary', { name: 'References' });
    fireEvent.click(within(rail).getByRole('button', { name: /Second document/ }));
    expect(screen.getByRole('img', { name: 'Second document page' })).toHaveAttribute('src', 'data:image/png;base64,second-picture');
    fireEvent.click(screen.getByRole('button', { name: 'Close document' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide references' }));
    expect(screen.queryByRole('complementary', { name: 'References' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Citations' })[0]);
    const older = screen.getByRole('complementary', { name: 'References' });
    expect(within(older).getByRole('button', { name: /First document/ })).toBeInTheDocument();
    expect(within(older).getByText('What is the RHEL plan?')).toBeInTheDocument();
    expect(within(older).queryByRole('button', { name: /Second document/ })).toBeNull();
  });

  it('hides the sidebar when the newest question has no citation', () => {
    const store = makeStore();
    const chunkId = 'pipelines/doc-1.pdf#1';
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [
          { type: 'human', id: 'q1', content: 'What is the RHEL plan?' } as unknown as Message,
          {
            type: 'ai',
            id: 'ai-cited',
            content: 'Answer',
            tool_calls: [
              {
                name: 'search',
                content: `Found 1 chunks for query in pipeline "docs":\n${JSON.stringify([{
                  file_id: 'doc-1',
                  chunk_id: chunkId,
                  chunk_text: 'First document',
                  regions: [{ pageNo: 6 }],
                }])}\n`,
              },
              {
                name: 'page-image',
                citation: {
                  _meta: { 'example.com/type': 'citation' },
                  content: [
                    { type: 'text', text: `Citation for chunk "${chunkId}"` },
                    { type: 'image', data: 'first-picture', mimeType: 'image/png' },
                  ],
                },
              },
            ],
          } as unknown as Message,
          { type: 'human', id: 'q2', content: 'What is the weather?' } as unknown as Message,
          { type: 'ai', id: 'ai-plain', content: 'It is sunny.' } as unknown as Message,
        ] })} />
      </Provider>,
    );
    expect(screen.queryByRole('complementary', { name: 'References' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Citations' }));
    expect(within(screen.getByRole('complementary', { name: 'References' })).getByRole('button', { name: /First document/ })).toBeInTheDocument();
  });

  it('leaves a tool result without the citation mark out of the sidebar', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [
          { type: 'human', id: 'q1', content: 'What is the RHEL plan?' } as unknown as Message,
          {
            type: 'ai',
            id: 'ai-plain',
            content: 'Answer',
            tool_calls: [{
              name: 'page-image',
              citation: {
                _meta: { label: 'citation' },
                content: [{ type: 'image', data: 'ignored', mimeType: 'image/png' }],
              },
            }],
          } as unknown as Message,
        ] })} />
      </Provider>,
    );
    expect(screen.queryByRole('complementary', { name: 'References' })).toBeNull();
    expect(screen.queryByRole('img', { name: /page$/ })).toBeNull();
  });

  it('shows a citation picture saved on the tool result', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [
          { type: 'human', id: 'q1', content: 'What is the RHEL plan?' } as unknown as Message,
          {
            type: 'ai',
            id: 'ai-artifact',
            content: 'Answer',
            tool_calls: [{
              name: 'page-image',
              artifact: {
                citation: {
                  _meta: { 'example.com/type': 'citation' },
                  content: [{ type: 'image', data: 'saved-picture', mimeType: 'image/png' }],
                },
              },
            }],
          } as unknown as Message,
        ] })} />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Cited page/ }));
    expect(screen.getByRole('img', { name: 'Cited page page' })).toHaveAttribute(
      'src',
      'data:image/png;base64,saved-picture',
    );
  });

  it('moves to the next picture and zooms', () => {
    const store = makeStore();
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [
          { type: 'human', id: 'q1', content: 'What is the RHEL plan?' } as unknown as Message,
          {
            type: 'ai',
            id: 'ai-pages',
            content: 'Answer',
            tool_calls: [{
              name: 'page-image',
              citation: {
                _meta: { 'example.com/type': 'citation' },
                content: [
                  { type: 'image', data: 'page-one', mimeType: 'image/png' },
                  { type: 'image', data: 'page-two', mimeType: 'image/png' },
                ],
              },
            }],
          } as unknown as Message,
        ] })} />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Cited page/ }));
    expect(screen.getByRole('img', { name: 'Cited page page' })).toHaveAttribute('src', 'data:image/png;base64,page-one');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(screen.getByRole('img', { name: 'Cited page page' })).toHaveAttribute('src', 'data:image/png;base64,page-two');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(screen.getByText('125%')).toBeInTheDocument();
  });

  it('titles a citation from the answer link when the chunk id is not a pdf path', () => {
    const store = makeStore();
    const chunkId = 'notes/strategy#2';
    render(
      <Provider store={store}>
        <ChatMessagesView {...makeBaseProps({ messages: [
          { type: 'human', id: 'q1', content: 'What is the plan?' } as unknown as Message,
          {
            type: 'ai',
            id: 'ai-link',
            content: `See [Our Product Strategy](${chunkId}).`,
            tool_calls: [
              {
                name: 'search',
                content: `Found 1 chunks for query in pipeline "docs":\n${JSON.stringify([{
                  file_id: 'strategy',
                  chunk_id: chunkId,
                  chunk_text: 'Long passage about the plan',
                  regions: [{ pageNo: 3 }],
                }])}\n`,
              },
              {
                name: 'page-image',
                citation: {
                  _meta: { 'example.com/type': 'citation' },
                  content: [
                    { type: 'text', text: `Source ${chunkId} in the notes.` },
                    { type: 'image', data: 'strategy-picture', mimeType: 'image/png' },
                  ],
                },
              },
            ],
          } as unknown as Message,
        ] })} />
      </Provider>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Our Product Strategy/ }));
    expect(screen.getByRole('img', { name: 'Our Product Strategy page' })).toHaveAttribute(
      'src',
      'data:image/png;base64,strategy-picture',
    );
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
