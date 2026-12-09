import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent, within, waitFor } from '@testing-library/react';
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

vi.mock('./McpAppHost', () => ({
  McpAppHostFromToolCall: ({ toolName }: { toolName: string }) => <div data-testid="mcp-app-host">{toolName}</div>,
}));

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

const msg = (m: Record<string, unknown>) => m as unknown as Message;
const HUMAN = msg({ type: 'human', content: 'Hello agent', id: 'h1' });

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    messages: [HUMAN],
    isLoading: false,
    pendingInterrupts: [],
    scrollAreaRef: React.createRef<HTMLDivElement>(),
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    liveActivityEvents: [] as any[],
    historicalActivities: {} as Record<string, any[]>,
    chatId: 'chat-1',
    traceId: null,
    ...overrides,
  };
}

function renderView(overrides: Record<string, unknown> = {}) {
  const store = makeStore();
  const props = baseProps(overrides);
  const utils = render(<Provider store={store}><ChatMessagesView {...(props as any)} /></Provider>);
  const rerender = (next: Record<string, unknown>) =>
    utils.rerender(<Provider store={store}><ChatMessagesView {...({ ...props, ...next } as any)} /></Provider>);
  return { ...utils, props, rerender };
}

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('ChatMessagesView — markdown answer rendering', () => {
  const markdown = [
    '# Title one',
    '## Title two',
    '### Title three',
    'A [link](https://example.com) and `inline`.',
    '- bullet a',
    '- bullet b',
    '',
    '1. first',
    '2. second',
    '',
    '> quoted',
    '',
    '---',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```',
    'const x = 1;',
    '```',
  ].join('\n');

  it('renders headings, links, lists, quotes, tables and code blocks', () => {
    renderView({ messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: markdown })] });
    expect(screen.getByRole('heading', { level: 1, name: 'Title one' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Title two' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 3, name: 'Title three' })).toBeInTheDocument();
    const link = screen.getByRole('link', { name: /link/ });
    expect(link).toHaveAttribute('href', 'https://example.com');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(link).getByText('(opens in new tab)')).toBeInTheDocument();
    expect(screen.getAllByRole('list')).toHaveLength(2);
    expect(screen.getByText('bullet a').tagName).toBe('LI');
    expect(screen.getByText('quoted').closest('blockquote')).not.toBeNull();
    expect(screen.getByRole('separator')).toBeInTheDocument();
    const table = screen.getByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Col A' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: '2' })).toBeInTheDocument();
    expect(screen.getByText('inline').tagName).toBe('CODE');
    expect(screen.getByText('const x = 1;').closest('pre')).not.toBeNull();
  });

  it('copies a code block and resets the copied state after 2 seconds', async () => {
    vi.useFakeTimers();
    renderView({ messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '```\nnpm test\n```' })] });
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(writeText).toHaveBeenCalledWith('npm test\n');
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeInTheDocument();
  });
});

describe('ChatMessagesView — copy message text', () => {
  it('copies thinking blocks, text blocks and stripped think tags with an AI label', async () => {
    const content = [
      { type: 'thinking', text: 'T1' },
      { type: 'thinking', reasoning: 'R1' },
      { type: 'thinking', signature: 'sig' },
      'Hello ',
      { type: 'text', text: '<think>inner</think>world' },
      { type: 'image', url: 'x' },
      { type: 'text', text: 42 },
    ];
    renderView({ messages: [HUMAN, msg({ type: 'ai', id: 'a1', content })] });
    fireEvent.click(within(screen.getAllByRole('article')[1]).getByRole('button', { name: 'Copy message' }));
    expect(writeText).toHaveBeenCalledWith(
      'T1\n\nR1\n\n{"type":"thinking","signature":"sig"}\n\ninner\n\nHello world\n\n[AI-generated]',
    );
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Copied' }).length).toBeGreaterThan(0));
  });

  it('joins every AI message of a turn and copies thinking-only text', () => {
    renderView({
      messages: [
        HUMAN,
        msg({ type: 'ai', id: 'a1', content: '<think>only thought</think>' }),
        msg({ type: 'tool', id: 't1', content: 'tool output' }),
        msg({ type: 'ai', id: 'a2', content: 'Final answer' }),
      ],
    });
    const article = screen.getAllByRole('article')[1];
    const buttons = within(article).getAllByRole('button', { name: 'Copy message' });
    fireEvent.click(buttons[buttons.length - 1]);
    expect(writeText).toHaveBeenCalledWith('only thought\n\nFinal answer\n\n[AI-generated]');
    // later AI messages of the same turn are folded into the first article
    expect(screen.getAllByRole('article')).toHaveLength(2);
  });

  it('disables copying when the reply has no text', () => {
    renderView({
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: { unexpected: true }, tool_calls: [{ id: 'c', name: 'search', args: {}, content: 'ok' }] })],
    });
    const article = screen.getAllByRole('article')[1];
    expect(within(article).getByRole('button', { name: 'Copy message' })).toBeDisabled();
  });
});

describe('ChatMessagesView — human messages', () => {
  it('renders and copies text extracted from array content', () => {
    renderView({
      messages: [msg({ type: 'human', id: 'h1', content: ['Hi ', { type: 'text', text: 'there' }, { type: 'image_url' }, 7] })],
    });
    const article = screen.getByRole('article', { name: 'Message from human' });
    expect(article).toHaveTextContent('Hi there');
    fireEvent.click(within(article).getByRole('button', { name: 'Copy message' }));
    expect(writeText).toHaveBeenCalledWith('Hi there');
  });

  it('renders empty text for non-string, non-array content', () => {
    renderView({ messages: [msg({ type: 'human', id: 'h1', content: { odd: true } })] });
    const article = screen.getByRole('article', { name: 'Message from human' });
    expect(within(article).getByRole('button', { name: 'Copy message' })).toBeDisabled();
  });

  it('edits the last human message and saves the trimmed text', () => {
    const onEditMessage = vi.fn();
    renderView({ onEditMessage, messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: 'Reply' })] });
    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    const box = screen.getByRole('textbox', { name: 'Edit message' });
    expect(box).toHaveValue('Hello agent');
    fireEvent.change(box, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save edited message' }));
    expect(onEditMessage).not.toHaveBeenCalled();
    expect(screen.getByRole('textbox', { name: 'Edit message' })).toBeInTheDocument();
    fireEvent.change(box, { target: { value: '  New question  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save edited message' }));
    expect(onEditMessage).toHaveBeenCalledExactlyOnceWith(0, 'New question');
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument();
  });

  it('cancels editing without calling the handler', () => {
    const onEditMessage = vi.fn();
    renderView({ onEditMessage });
    fireEvent.click(screen.getByRole('button', { name: 'Edit message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel editing message' }));
    expect(onEditMessage).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: 'Edit message' })).not.toBeInTheDocument();
    expect(screen.getByText('Hello agent')).toBeInTheDocument();
  });

  it('only allows editing the last human message when idle and a handler exists', () => {
    const onEditMessage = vi.fn();
    const messages = [
      msg({ type: 'human', id: 'h0', content: 'old' }),
      msg({ type: 'ai', id: 'a0', content: 'r' }),
      msg({ type: 'human', id: 'h1', content: 'new' }),
    ];
    const { rerender } = renderView({ onEditMessage, messages });
    const edits = screen.getAllByRole('button', { name: 'Edit message' });
    expect(edits[0]).toBeDisabled();
    expect(edits[1]).toBeEnabled();
    rerender({ isLoading: true });
    expect(screen.getAllByRole('button', { name: 'Edit message' })[1]).toBeDisabled();
    rerender({ isLoading: false, onEditMessage: undefined });
    expect(screen.getAllByRole('button', { name: 'Edit message' })[1]).toBeDisabled();
  });
});

describe('ChatMessagesView — current turn status', () => {
  it('lists running, failed and finished tool steps for the current turn', () => {
    renderView({
      isLoading: true,
      messages: [
        msg({ type: 'ai', id: 'old', content: '', tool_calls: [{ id: 'old-call', name: 'old_tool', content: 'x' }] }),
        HUMAN,
        msg({
          type: 'ai', id: 'a1', content: '', tool_calls: [
            { id: 'c1', name: 'search', args: {} },
            { name: 'fetch_page', args: {}, content: 'ok' },
            { id: 'c3', name: 'broken', args: {}, content: 'boom', status: 'error' },
            { id: 'c4', name: 'write_todos', args: {} },
            { id: 'c5', name: '', args: {} },
          ],
        }),
        msg({ type: 'ai', id: 'a2', content: 'text only' }),
      ],
    });
    const status = screen.getAllByRole('status').find((el) => el.textContent?.includes('search'))!;
    expect(status).toHaveTextContent('Running');
    expect(status).toHaveTextContent('Completed');
    expect(status).toHaveTextContent('Failed');
    expect(status).not.toHaveTextContent('old_tool');
    expect(status).not.toHaveTextContent('write_todos');
    expect(status).not.toHaveTextContent('Synthesizing answer...');
  });

  it('adds a synthesizing step once every tool is finished', () => {
    renderView({
      isLoading: true,
      messages: [HUMAN, msg({ type: 'ai', content: '', tool_calls: [{ name: 'search', args: {}, content: 'done' }] })],
    });
    const status = screen.getAllByRole('status').find((el) => el.textContent?.includes('Synthesizing'))!;
    expect(status).toHaveTextContent('search');
    expect(status).toHaveTextContent('Completed');
  });

  it('shows Thinking when the turn has no tool calls', () => {
    renderView({ isLoading: true, messages: [HUMAN, msg({ type: 'ai', id: 'a', content: 'partial', tool_calls: 'bad' })] });
    expect(screen.getAllByRole('status').some((el) => el.textContent?.includes('Thinking...'))).toBe(true);
  });
});

describe('ChatMessagesView — tool cards', () => {
  it('shows an error label for a failed tool and a truncated query hint', () => {
    const query = 'q'.repeat(60);
    renderView({
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', tool_calls: [
        { id: 't1', name: 'search', args: { query }, content: 'not found', status: 'error' },
      ] })],
    });
    expect(screen.getByText(`"${'q'.repeat(47)}..."`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand tool call: search' }));
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('not found')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse tool call: search' }));
    expect(screen.queryByText('not found')).not.toBeInTheDocument();
  });

  it('opens large structured results in the artifact viewer', () => {
    const big = { rows: Array.from({ length: 10 }, (_, i) => ({ id: i, label: `row-${i}` })) };
    renderView({
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', tool_calls: [{ id: 't1', name: 'lookup', args: { query: ' ' }, content: big }] })],
    });
    fireEvent.click(screen.getByRole('button', { name: 'Expand tool call: lookup' }));
    expect(screen.getByText('lookup result')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy content' })).toBeInTheDocument();
  });

  it('replaces an earlier copy of the same tool call and keeps id-less calls', () => {
    renderView({
      messages: [
        HUMAN,
        msg({ type: 'ai', id: 'a1', content: '', tool_calls: [{ id: 'same', name: 'search', args: {} }] }),
        msg({ type: 'ai', id: 'a2', content: '', tool_calls: [
          { id: 'same', name: 'search', args: {}, content: 'final result' },
          { name: 'anon', args: {} },
        ] }),
      ],
    });
    expect(screen.getAllByText('search', { exact: true })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Expand tool call: search' }));
    expect(screen.getByText('final result')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand tool call: anon' }));
    expect(screen.getByText('Waiting...')).toBeInTheDocument();
    expect(screen.getByText('Running...')).toBeInTheDocument();
  });

  it('auto-opens an MCP app while the reply is streaming', () => {
    renderView({
      isLoading: true,
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', tool_calls: [{
        id: 'chart', name: 'show_chart', args: {}, mcpApp: { server: 'charts', resourceUri: 'ui://charts/app.html' },
      }] })],
    });
    expect(screen.getByTestId('mcp-app-host')).toHaveTextContent('show_chart');
    expect(screen.getByRole('button', { name: 'Collapse tool call: show_chart' })).toBeInTheDocument();
  });

  it('shows an answered clarify with no question as the answer only', () => {
    renderView({
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', tool_calls: [
        { id: 'c1', name: 'clarify', args: ['bad'], content: ' metric ' },
        { id: 'c2', name: 'clarify', args: { question: 'Which?' }, content: 42 },
      ] })],
    });
    const group = screen.getByRole('group', { name: 'Answered question' });
    expect(group).toHaveTextContent('metric');
    expect(within(group).getByText('metric')).toHaveClass('text-muted-foreground');
    expect(screen.queryByText('Which?')).not.toBeInTheDocument();
  });

  it('renders custom data blocks attached to a message', () => {
    renderView({
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: 'See table', custom_data: { type: 'table', headers: ['Name'], rows: [['Ada']] } })],
    });
    expect(screen.getByRole('grid', { name: 'Structured data table' })).toBeInTheDocument();
    expect(screen.getByText('Ada')).toBeInTheDocument();
  });
});

describe('ChatMessagesView — thinking', () => {
  it('labels live thinking and lets the user collapse it', () => {
    renderView({
      thinkingLive: true,
      isLoading: true,
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', thinking: 'Considering options' })],
    });
    const toggle = screen.getByRole('button', { name: /Thinking\.\.\./ });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: /Thought process/ })).toHaveAttribute('aria-expanded', 'false');
  });
});

describe('ChatMessagesView — buildTurnSegments', () => {
  it('splits text from thoughts and ignores non-AI messages', () => {
    const segments = buildTurnSegments([
      msg({ type: 'human', id: 'h', content: 'q' }),
      msg({ type: 'ai', id: 'a', content: 'Intro', thinking: 'plan', tool_calls: [{ id: 't', name: 'x', args: {} }] }),
    ]);
    expect(segments).toEqual([
      { type: 'thought', items: [{ kind: 'thinking', text: 'plan' }] },
      { type: 'stream', text: 'Intro' },
      { type: 'thought', items: [{ kind: 'tools', tools: [{ id: 't', name: 'x', args: {} }] }] },
    ]);
  });

  it('drops a tools piece whose calls were all seen before', () => {
    const call = { id: 't', name: 'x', args: {} };
    const segments = buildTurnSegments([
      msg({ type: 'ai', id: 'a', content: '', tool_calls: [call] }),
      msg({ type: 'ai', id: 'b', content: '', tool_calls: [{ ...call, content: 'done' }] }),
    ]);
    expect(segments).toEqual([{ type: 'thought', items: [{ kind: 'tools', tools: [{ ...call, content: 'done' }] }] }]);
  });
});

describe('ChatMessagesView — effects and chrome', () => {
  it('announces the final answer to screen readers when loading ends', () => {
    vi.useFakeTimers();
    const answer = msg({ type: 'ai', id: 'a1', content: '<think>x</think>The answer is 4' });
    const { rerender, container } = renderView({ isLoading: true, messages: [HUMAN, answer] });
    rerender({ isLoading: false });
    act(() => { vi.advanceTimersByTime(60); });
    const live = container.querySelector('.sr-only[aria-atomic="true"]')!;
    expect(live).toHaveTextContent('The answer is 4');
  });

  it('makes no announcement when there is no AI text', () => {
    vi.useFakeTimers();
    const { rerender, container } = renderView({ isLoading: true, messages: [HUMAN] });
    rerender({ isLoading: false });
    act(() => { vi.advanceTimersByTime(60); });
    const live = container.querySelector('.sr-only[aria-atomic="true"]')!;
    expect(live).toHaveTextContent('');
    rerender({ isLoading: true, messages: [HUMAN, msg({ type: 'ai', id: 'a', content: '   ' })] });
    rerender({ isLoading: false, messages: [HUMAN, msg({ type: 'ai', id: 'a', content: '   ' })] });
    act(() => { vi.advanceTimersByTime(60); });
    expect(live.textContent).toBe('');
  });

  it('focuses the chat input once the pending interrupt is resolved', () => {
    const chatInputRef = React.createRef<HTMLTextAreaElement>();
    const interrupt = { id: 'i1', resumable: true, value: { type: 'mcp_auth_required' } };
    const { rerender } = renderView({ chatInputRef, pendingInterrupts: [interrupt], interruptContent: <div>Sign in</div> });
    act(() => { chatInputRef.current?.blur(); });
    expect(document.activeElement).not.toBe(chatInputRef.current);
    rerender({ pendingInterrupts: [], interruptContent: undefined });
    expect(chatInputRef.current).not.toBeNull();
    expect(document.activeElement).toBe(chatInputRef.current);
  });

  it('exports as markdown or JSON from the menu', async () => {
    const onExportMarkdown = vi.fn();
    const onExportJson = vi.fn();
    renderView({ onExportMarkdown, onExportJson, messages: [HUMAN, msg({ type: 'ai', id: 'a', content: 'x' })] });
    fireEvent.click(screen.getByRole('button', { name: 'Export conversation' }));
    fireEvent.click(await screen.findByText('Export as Markdown'));
    expect(onExportMarkdown).toHaveBeenCalledTimes(1);
    expect(onExportJson).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText('Export as JSON')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Export conversation' }));
    fireEvent.click(await screen.findByText('Export as JSON'));
    expect(onExportJson).toHaveBeenCalledTimes(1);
  });

  it('hides the export menu without both handlers or messages', () => {
    const { rerender } = renderView({ onExportMarkdown: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Export conversation' })).not.toBeInTheDocument();
    rerender({ onExportJson: vi.fn(), messages: [] });
    expect(screen.queryByRole('button', { name: 'Export conversation' })).not.toBeInTheDocument();
  });

  it('retries from the no-response notice', () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    renderView({ onRetry });
    act(() => { vi.advanceTimersByTime(1600); });
    fireEvent.click(screen.getByRole('button', { name: 'Retry operation' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('retries from the standalone error block', () => {
    const onRetry = vi.fn();
    renderView({ onRetry, errorMessage: 'boom', messages: [HUMAN, msg({ type: 'ai', id: 'a', content: 'part' })] });
    fireEvent.click(screen.getByRole('button', { name: 'Retry operation' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('shows response timing for the latest reply only when idle', () => {
    const messages = [HUMAN, msg({ type: 'ai', id: 'a', content: 'x' })];
    const { rerender } = renderView({ messages, lastResponseTiming: { timeToFirstTokenMs: 123.4, totalDurationMs: 2500 } });
    expect(screen.getByText('Response time: 2.5s')).toBeInTheDocument();
    expect(screen.getByText('First token: 123ms')).toBeInTheDocument();
    rerender({ lastResponseTiming: { timeToFirstTokenMs: null, totalDurationMs: 1000 } });
    expect(screen.getByText('Response time: 1.0s')).toBeInTheDocument();
    expect(screen.queryByText(/First token/)).not.toBeInTheDocument();
  });

  it('marks existing feedback, falling back to index keys when messages lack ids', () => {
    renderView({
      messages: [msg({ type: 'human', content: 'q' }), msg({ type: 'ai', content: 'answer' })],
      messageFeedback: { 'msg-1': 'down' },
    });
    expect(screen.getByRole('button', { name: 'Rate response as not helpful' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Rate response as helpful' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('keeps tool messages and id-less follow-up AI messages out of the article list', () => {
    renderView({
      messages: [
        msg({ type: 'human', content: 'q' }),
        msg({ type: 'ai', content: 'first' }),
        msg({ type: 'tool', content: 'out' }),
        msg({ type: 'ai', content: 'second' }),
      ],
    });
    expect(screen.getAllByRole('article')).toHaveLength(2);
    expect(screen.getByText('second')).toBeInTheDocument();
    expect(screen.queryByText('out')).not.toBeInTheDocument();
  });
});

describe('ChatMessagesView — question placement edge cases', () => {
  const subagent = { id: 'sa', name: 'task', args: { subagent_type: 'analyst', description: 'Work' } };

  it('nests a question whose interrupt value is a JSON string', () => {
    renderView({
      interruptContent: 'Pick a region',
      pendingInterrupts: [{ id: 'q', resumable: true, value: JSON.stringify({ type: 'user_question' }) }],
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', tool_calls: [subagent, { id: 'done', name: 'search', args: {}, content: 'ok' }] })],
    });
    expect(screen.getAllByRole('article')[1]).toHaveTextContent('Pick a region');
  });

  it('keeps the question at the bottom for invalid JSON or a parent clarify', () => {
    const { rerender } = renderView({
      interruptContent: <div>Bottom question</div>,
      pendingInterrupts: [{ id: 'q', resumable: true, value: '{not json' }],
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', tool_calls: [subagent] })],
    });
    expect(screen.getAllByRole('article')[1]).not.toHaveTextContent('Bottom question');
    expect(screen.getByText('Bottom question')).toBeInTheDocument();
    rerender({
      pendingInterrupts: [{ id: 'q', resumable: true, value: { type: 'user_question' } }],
      messages: [HUMAN, msg({ type: 'ai', id: 'a1', content: '', tool_calls: [subagent, { id: 'cl', name: 'clarify', args: { question: 'x' } }] })],
    });
    expect(screen.getAllByRole('article')[1]).not.toHaveTextContent('Bottom question');
    expect(screen.getByText('Bottom question')).toBeInTheDocument();
  });

  it('renders an unmatched approval for an interrupt without an id, with controls disabled', () => {
    const onInterruptResume = vi.fn();
    renderView({
      onInterruptResume,
      pendingInterrupts: [{ resumable: true, value: { action_requests: [{ name: 'delete_file', args: { path: '/x' } }], review_configs: [] } }],
    });
    expect(screen.getByText('delete_file')).toBeInTheDocument();
    const approve = screen.getByRole('button', { name: /^Approve/ });
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
    expect(onInterruptResume).not.toHaveBeenCalled();
  });
});

describe('ChatMessagesView — remaining branches', () => {
  it('resets the message copy button after 2 seconds', async () => {
    vi.useFakeTimers();
    renderView();
    fireEvent.click(screen.getByRole('button', { name: 'Copy message' }));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByRole('button', { name: 'Copy message' })).toBeInTheDocument();
  });

  it('never renders markdown images in an answer', () => {
    const { container } = renderView({
      messages: [HUMAN, msg({ type: 'ai', id: 'a', content: 'Look ![chart](https://example.com/c.png) here' })],
    });
    expect(screen.getByText(/Look/)).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('ignores tool messages when building the current turn status', () => {
    renderView({
      isLoading: true,
      messages: [
        HUMAN,
        msg({ type: 'ai', id: 'a', content: '', tool_calls: [{ id: 'c', name: 'search', args: {} }] }),
        msg({ type: 'tool', id: 't', content: 'raw tool output' }),
      ],
    });
    const status = screen.getAllByRole('status').find((el) => el.textContent?.includes('search'))!;
    expect(status).toHaveTextContent('Running');
    expect(status).not.toHaveTextContent('raw tool output');
  });

  it('closes the export menu with Escape without exporting', async () => {
    const onExportMarkdown = vi.fn();
    const onExportJson = vi.fn();
    renderView({ onExportMarkdown, onExportJson, messages: [HUMAN, msg({ type: 'ai', id: 'a', content: 'x' })] });
    const toggle = screen.getByRole('button', { name: 'Export conversation' });
    fireEvent.click(toggle);
    expect(await screen.findByText('Export as Markdown')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByText('Export as Markdown'), { key: 'Escape' });
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));
    expect(onExportMarkdown).not.toHaveBeenCalled();
    expect(onExportJson).not.toHaveBeenCalled();
  });

  it('binds a subagent approval to its task call and renders id-less subagents', () => {
    const onInterruptResume = vi.fn();
    const args = { subagent_type: 'researcher', description: 'Dig in' };
    renderView({
      onInterruptResume,
      pendingInterrupts: [{ id: 'sub', resumable: true, value: { action_requests: [{ name: 'task', args }], review_configs: [] } }],
      messages: [HUMAN, msg({ type: 'ai', id: 'a', content: '', tool_calls: [
        { id: 'sa', name: 'task', args },
        { name: 'task', args: { subagent_type: 'writer', description: 'Draft' }, content: 'drafted' },
      ] })],
    });
    const article = screen.getAllByRole('article')[1];
    expect(within(article).getAllByText(/researcher/i).length).toBeGreaterThan(0);
    expect(within(article).getAllByText(/writer/i).length).toBeGreaterThan(0);
    fireEvent.click(within(article).getByRole('button', { name: /^Approve/ }));
    expect(onInterruptResume).toHaveBeenCalledExactlyOnceWith([{ type: 'approve' }], 'sub');
  });

  it('marks thinking live for an id-less latest reply', () => {
    renderView({
      thinkingLive: true,
      isLoading: true,
      messages: [msg({ type: 'human', content: 'q' }), msg({ type: 'ai', content: '', thinking: 'pondering' })],
    });
    expect(screen.getByRole('button', { name: /Thinking\.\.\./ })).toHaveAttribute('aria-expanded', 'true');
  });
});
