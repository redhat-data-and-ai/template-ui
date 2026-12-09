import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { Message } from '@langchain/langgraph-sdk';
import { useDataStream } from './useDataStream';
import { chatStorage } from '@/services/chatStorage';

const tokenState = vi.hoisted(() => ({ token: null as string | null }));

vi.mock('./useRefreshableToken', () => ({
  useRefreshableToken: () => ({ token: tokenState.token }),
}));

vi.mock('@/services/chatStorage', () => ({
  chatStorage: {
    loadChats: vi.fn(() => []),
    saveChatByThreadId: vi.fn(),
  },
}));

const loadChats = vi.mocked(chatStorage.loadChats);
const saveChat = vi.mocked(chatStorage.saveChatByThreadId);

const human = (content: string) => ({ type: 'human', content, id: 'h1' }) as Message;
const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

function sseResponse(chunks: string[], init: { status?: number } = {}) {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
  return new Response(body, { status: init.status ?? 200 });
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  tokenState.token = null;
  loadChats.mockReset().mockReturnValue([]);
  saveChat.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(props: Partial<{ apiUrl: string; threadId: string }> = {}) {
  const onError = vi.fn();
  const hook = renderHook(() => useDataStream({ apiUrl: props.apiUrl ?? 'https://api.test', threadId: props.threadId ?? 't1', onError }));
  return { onError, ...hook };
}

describe('useDataStream — initial state', () => {
  it('loads persisted messages for the thread', () => {
    const stored = [human('saved')];
    loadChats.mockReturnValue([{ id: 'other', messages: [] }, { id: 't1', messages: stored }] as never);
    const { result } = setup();
    expect(result.current.messages).toEqual(stored);
    expect(result.current.isLoading).toBe(false);
    expect(result.current.streamEvents).toEqual([]);
    expect(saveChat).toHaveBeenCalledWith('t1', stored);
  });

  it('starts empty when the thread has no stored chat or no messages', () => {
    loadChats.mockReturnValue([{ id: 't1' }] as never);
    expect(setup().result.current.messages).toEqual([]);
  });

  it('starts empty and logs when storage throws', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    loadChats.mockImplementation(() => { throw new Error('corrupt'); });
    const { result } = setup();
    expect(result.current.messages).toEqual([]);
    expect(err).toHaveBeenCalledWith('Error loading messages:', expect.any(Error));
  });
});

describe('useDataStream — submit', () => {
  it('posts the last message with token header and streams tokens into one AI message', async () => {
    tokenState.token = 'tok-9';
    fetchMock.mockResolvedValue(sseResponse([
      frame({ type: 'token', content: 'Hel', chunk_id: 1 }),
      // split frame across chunks to exercise buffering
      'data: {"type":"token","content":"lo","chu',
      'nk_id":2}\n\n',
      frame({ type: 'token', content: 'DUP', chunk_id: 2 }),
      '\n\n',
      'data: [DONE]\n\n',
      frame({ type: 'token', content: 'ignored', chunk_id: 3 }),
    ]));
    const { result } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.test/v1/stream');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Token': 'tok-9' });
    expect(init.credentials).toBe('include');
    expect(JSON.parse(init.body)).toEqual({
      message: 'hi',
      thread_id: 't1',
      session_id: 't1',
      user_id: 'test.user',
      stream_tokens: true,
    });
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[1]).toMatchObject({ type: 'ai', content: 'Hello' });
    expect(result.current.isLoading).toBe(false);
    expect(saveChat).toHaveBeenCalledWith('t1', [human('hi')]);
  });

  it('uses the agent API base URL and default ids when apiUrl/threadId are empty', async () => {
    fetchMock.mockResolvedValue(sseResponse(['DONE\n\n']));
    const { result } = setup({ apiUrl: '', threadId: '' });
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toMatch(/\/v1\/stream$/);
    expect(url).not.toContain('https://api.test');
    expect(init.headers).not.toHaveProperty('X-Token');
    const body = JSON.parse(init.body);
    expect(body.thread_id).toBe('default-thread');
    expect(body.session_id).toBe('default-session');
  });

  it('handles tool calls, tool results and ignores human/unknown messages', async () => {
    fetchMock.mockResolvedValue(sseResponse([
      frame({ type: 'token', content: 'Thinking', chunk_id: 1 }),
      frame({ type: 'message', content: { type: 'ai', content: '', id: 'a1', tool_calls: [{ id: 'c1', name: 'search', args: {} }, { id: 'c2', name: 'other', args: {} }] } }),
      frame({ type: 'message', content: { type: 'human', content: 'echo' } }),
      frame({ type: 'message', content: { type: 'ai', content: 'no tools', tool_calls: [] } }),
      frame({ type: 'message', content: { type: 'tool', tool_call_id: 'c2', content: 'found' } }),
      frame({ type: 'message', content: { type: 'tool', tool_call_id: 'missing', content: 'x' } }),
      frame({ type: 'message', content: { type: 'tool', content: 'no id' } }),
      frame({ type: 'token', content: 42 }),
      // Token after a message starts a fresh AI message.
      frame({ type: 'token', content: 'Done' }),
      frame({ type: 'token', content: '!' }),
    ]));
    const { result } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    const msgs = result.current.messages as Array<{ type: string; content: string; tool_calls?: Array<{ id: string; content?: string }> }>;
    expect(msgs.map((m) => m.type)).toEqual(['human', 'ai', 'ai', 'ai']);
    expect(msgs[1].content).toBe('Thinking');
    expect(msgs[2].tool_calls).toEqual([
      { id: 'c1', name: 'search', args: {} },
      { id: 'c2', name: 'other', args: {}, content: 'found' },
    ]);
    expect(msgs[3].content).toBe('Done!');
  });

  it('does not append a token when the last message is no longer an AI message', async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
    fetchMock.mockResolvedValue(new Response(body, { status: 200 }));
    const { result } = setup();
    let done!: Promise<void>;
    await act(async () => {
      done = result.current.submit({ messages: [human('hi')] });
      controller.enqueue(encoder.encode(frame({ type: 'token', content: 'A' })));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(result.current.messages[1]).toMatchObject({ type: 'ai', content: 'A' });
    act(() => result.current.setMessages(() => [human('reset')]));
    await act(async () => {
      controller.enqueue(encoder.encode(frame({ type: 'token', content: 'B' })));
      controller.close();
      await done;
    });
    expect(result.current.messages).toEqual([human('reset')]);
  });

  it('starts a token message with empty previous content', async () => {
    fetchMock.mockResolvedValue(sseResponse([
      frame({ type: 'token', content: '' }),
      frame({ type: 'token', content: 'x' }),
    ]));
    const { result } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    expect(result.current.messages[1]).toMatchObject({ content: 'x' });
  });

  it('warns and skips malformed JSON frames', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fetchMock.mockResolvedValue(sseResponse(['data: {bad json\n\n', frame({ type: 'token', content: 'ok' })]));
    const { result } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    expect(warn).toHaveBeenCalledWith('Failed to parse JSON chunk:', '{bad json', expect.any(Error));
    expect(result.current.messages[1]).toMatchObject({ content: 'ok' });
  });

  it('accepts frames without the data: prefix', async () => {
    fetchMock.mockResolvedValue(sseResponse([`${JSON.stringify({ type: 'token', content: 'raw' })}\n\n`]));
    const { result } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    expect(result.current.messages[1]).toMatchObject({ content: 'raw' });
  });
});

describe('useDataStream — errors and abort', () => {
  it('reports HTTP errors via onError', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue(new Response('nope', { status: 503 }));
    const { result, onError } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'HTTP error! status: 503' }));
    expect(err).toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
  });

  it('reports a missing response body', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetchMock.mockResolvedValue({ ok: true, body: null });
    const { result, onError } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Failed to get reader from response body' }));
  });

  it('ignores AbortError and non-Error rejections', async () => {
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    const { result, onError } = setup();
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    fetchMock.mockRejectedValueOnce('string failure');
    await act(async () => { await result.current.submit({ messages: [human('hi')] }); });
    expect(onError).not.toHaveBeenCalled();
    expect(result.current.isLoading).toBe(false);
  });

  function abortableFetch(signals: AbortSignal[]) {
    return (_url: string, init: { signal: AbortSignal }) => {
      signals.push(init.signal);
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    };
  }

  it('stop() aborts the in-flight request', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementation(abortableFetch(signals));
    const { result, onError } = setup();
    let pending!: Promise<void>;
    act(() => { pending = result.current.submit({ messages: [human('one')] }); });
    expect(result.current.isLoading).toBe(true);
    act(() => result.current.stop());
    expect(signals[0].aborted).toBe(true);
    await act(async () => { await pending; });
    expect(result.current.isLoading).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('a new submit aborts the previous request', async () => {
    const signals: AbortSignal[] = [];
    fetchMock.mockImplementationOnce(abortableFetch(signals));
    fetchMock.mockResolvedValueOnce(sseResponse([frame({ type: 'token', content: 'second' })]));
    const { result, onError } = setup();
    let first!: Promise<void>;
    act(() => { first = result.current.submit({ messages: [human('one')] }); });
    let second!: Promise<void>;
    act(() => { second = result.current.submit({ messages: [human('two')] }); });
    expect(signals[0].aborted).toBe(true);
    await act(async () => { await first; await second; });
    expect(result.current.messages).toMatchObject([{ content: 'two' }, { type: 'ai', content: 'second' }]);
    expect(onError).not.toHaveBeenCalled();
  });

  it('stop() is safe when nothing is streaming', () => {
    const { result } = setup();
    act(() => result.current.stop());
    expect(result.current.isLoading).toBe(false);
  });
});
