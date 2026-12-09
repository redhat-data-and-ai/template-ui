import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StreamingManager } from './StreamingManager';
import type { StreamCallback } from './StreamingManager';
import { markChatAsClientCreated, isClientCreatedChat, unmarkChatAsClientCreated } from '@/services/newChatTracker';

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeTokenSSE(content: string, chunkId: number, messageId?: string): string {
  const payload: Record<string, unknown> = { type: 'token', content, chunk_id: chunkId };
  if (messageId !== undefined) {
    payload.message_id = messageId;
  }
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function makeInterruptSSE(value: object | string, chunkId: number): string {
  return `data: ${JSON.stringify({
    type: 'interrupt',
    content: { value, resumable: true },
    chunk_id: chunkId,
  })}\n\n`;
}

function makeStreamResponse(sseBody: string): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sseBody));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeCallbacks(overrides: Partial<StreamCallback> = {}): StreamCallback {
  return {
    onToken: vi.fn(),
    onMessage: vi.fn(),
    onInterrupt: vi.fn(),
    onError: vi.fn(),
    onDone: vi.fn(),
    onStatusChange: vi.fn(),
    onMcpStatus: vi.fn(),
    onMetadata: vi.fn(),
    ...overrides,
  };
}

const BASE_REQUEST = {
  message: 'hello',
  threadId: 'thread-1',
  userId: 'user-1',
  apiUrl: 'http://localhost:8080/api/proxy/agent',
};

// ── Tests ────────────────────────────────────────────────────────────────────

describe('StreamingManager', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    unmarkChatAsClientCreated(BASE_REQUEST.threadId);
    vi.restoreAllMocks();
  });

  it('sends the exact interrupt-keyed resume map', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse('data: [DONE]\n\n'));
    const responses = { ['a'.repeat(32)]: { decisions: [{type: 'approve' as const}] } };
    await new StreamingManager().stream({...BASE_REQUEST, resume:true, resumeResponses:responses},makeCallbacks());
    const body = JSON.parse(vi.mocked(fetch).mock.calls[0][1]!.body as string);
    expect(body.message).toEqual(responses);
    expect(body.resume).toBe(true);
  });

  it('sends requested_subagents with the message and omits them when resuming', async () => {
    const sseBody = makeTokenSSE('Hello', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockImplementation(() => Promise.resolve(makeStreamResponse(sseBody)));

    const manager = new StreamingManager();
    await manager.stream(
      { ...BASE_REQUEST, message: '/analyst /publisher compare', requestedSubagents: ['analyst', 'publisher'] },
      makeCallbacks(),
    );

    const sent = JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body));
    expect(sent.message).toBe('/analyst /publisher compare');
    expect(sent.requested_subagents).toEqual(['analyst', 'publisher']);

    const responses = { ['a'.repeat(32)]: { decisions: [{ type: 'approve' as const }] } };
    await manager.stream(
      { ...BASE_REQUEST, resume: true, resumeResponses: responses, requestedSubagents: ['analyst'] },
      makeCallbacks(),
    );
    const resumed = JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body));
    expect(resumed.resume).toBe(true);
    expect(resumed.requested_subagents).toBeUndefined();
  });

  it('reattaches to a live run and keeps the subagent stamp', async () => {
    const payload = {
      type: 'token', content: 'Hello', chunk_id: 0, message_id: 'sub-1', subagent_tool_call_id: 'call-parent',
    };
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(`data: ${JSON.stringify(payload)}\n\n`));
    const callbacks = makeCallbacks();
    await new StreamingManager().attach('thread-1', 'run-9', callbacks);
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toContain('/v1/stream/thread-1/run-9');
    expect(init?.method).toBe('GET');
    expect(callbacks.onToken).toHaveBeenCalledWith('Hello', 'sub-1', undefined, 'call-parent', false);
  });

  // ── Happy path: token + done ───────────────────────────────────────────────
  it('calls onToken then onDone for a normal stream', async () => {
    const sseBody = makeTokenSSE('Hello', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onToken).toHaveBeenCalledWith('Hello', undefined);
    expect(callbacks.onDone).toHaveBeenCalledOnce();
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  // ── Status transitions: connecting → streaming → idle ────────────────────
  it('emits connecting → streaming → idle status changes', async () => {
    const sseBody = makeTokenSSE('Hi', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const statuses: string[] = [];
    const callbacks = makeCallbacks({ onStatusChange: (s) => statuses.push(s) });
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(statuses).toContain('connecting');
    expect(statuses).toContain('streaming');
    expect(statuses).toContain('idle');
  });

  // ── Interrupt chunk → onInterrupt called ─────────────────────────────────
  it('calls onInterrupt when an interrupt chunk arrives', async () => {
    const interruptValue = {
      action_requests: [{ name: 'create_pr', args: {} }],
      review_configs: [{ action_name: 'create_pr', allowed_decisions: ['approve', 'reject'] }],
    };
    const sseBody = makeInterruptSSE(interruptValue, 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onInterrupt).toHaveBeenCalledOnce();
    const [payload] = vi.mocked(callbacks.onInterrupt).mock.calls[0];
    expect(payload.resumable).toBe(true);
    expect(payload.value).toMatchObject(interruptValue);
  });

  // ── Duplicate chunk_id deduplication ─────────────────────────────────────
  it('ignores a chunk with a duplicate chunk_id', async () => {
    const sseBody =
      makeTokenSSE('First', 5) +
      makeTokenSSE('Duplicate', 5) + // same chunk_id
      'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onToken).toHaveBeenCalledTimes(1);
    expect(callbacks.onToken).toHaveBeenCalledWith('First', undefined);
  });

  // ── HTTP error → onError + status 'error' ────────────────────────────────
  it('calls onError and emits error status for a non-2xx response', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('Internal Server Error', { status: 500 }),
    );

    const statuses: string[] = [];
    const callbacks = makeCallbacks({ onStatusChange: (s) => statuses.push(s) });
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    expect(statuses).toContain('error');
  });

  // ── cancel() → AbortError → status 'cancelled' ───────────────────────────
  it('emits cancelled status when cancel() is called during stream', async () => {
    vi.mocked(fetch).mockImplementationOnce(
      (_url, opts) =>
        new Promise<Response>((_resolve, reject) => {
          opts?.signal?.addEventListener('abort', () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    );

    const statuses: string[] = [];
    const callbacks = makeCallbacks({ onStatusChange: (s) => statuses.push(s) });
    const manager = new StreamingManager();

    const streamPromise = manager.stream(BASE_REQUEST, callbacks);
    manager.cancel();
    await streamPromise;

    expect(statuses).toContain('cancelled');
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it('leaves the replacement stream cancellable after the old stream finishes aborting', async () => {
    let secondSignal: AbortSignal | undefined;
    vi.mocked(fetch)
      .mockImplementationOnce((_url, opts) => new Promise((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }))
      .mockImplementationOnce((_url, opts) => new Promise((_resolve, reject) => {
        secondSignal = opts?.signal ?? undefined;
        opts?.signal?.addEventListener('abort', () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        });
      }));

    const manager = new StreamingManager();
    const first = manager.stream(BASE_REQUEST, makeCallbacks());
    const second = manager.stream(BASE_REQUEST, makeCallbacks());
    await first;
    manager.cancel();

    expect(secondSignal?.aborted).toBe(true);
    await second;
  });

  it('does not let an older aborted reply mark a finished reply cancelled', async () => {
    let rejectOld: ((error: Error) => void) | undefined;
    vi.mocked(fetch)
      .mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => {
        rejectOld = reject;
      }))
      .mockResolvedValueOnce(makeStreamResponse('data: [DONE]\n\n'));

    const manager = new StreamingManager();
    const older = manager.stream(BASE_REQUEST, makeCallbacks());
    const newer = manager.stream(BASE_REQUEST, makeCallbacks());
    await newer;
    expect(manager.getStatus()).toBe('idle');

    const aborted = new Error('Aborted');
    aborted.name = 'AbortError';
    rejectOld?.(aborted);
    await older;

    expect(manager.getStatus()).toBe('idle');
  });

  // ── getStatus() reflects current state ───────────────────────────────────
  it('getStatus() returns idle before and after a completed stream', async () => {
    const sseBody = makeTokenSSE('Hi', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const manager = new StreamingManager();
    expect(manager.getStatus()).toBe('idle');
    await manager.stream(BASE_REQUEST, makeCallbacks());
    expect(manager.getStatus()).toBe('idle');
  });

  // ── Multiple tokens in one stream ────────────────────────────────────────
  it('calls onToken for each token chunk in the stream', async () => {
    const sseBody =
      makeTokenSSE('Hello', 0) +
      makeTokenSSE(' world', 1) +
      'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onToken).toHaveBeenCalledTimes(2);
    expect(vi.mocked(callbacks.onToken).mock.calls[0][0]).toBe('Hello');
    expect(vi.mocked(callbacks.onToken).mock.calls[1][0]).toBe(' world');
  });

  // ── No reader from response body ─────────────────────────────────────────
  it('calls onError when response body is null', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(null, { status: 200 }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
  });

  // ── Plain-string interrupt propagated to onInterrupt ─────────────────────
  it('propagates a plain-string interrupt value to onInterrupt', async () => {
    const sseBody = makeInterruptSSE('Approve this action?', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onInterrupt).toHaveBeenCalledOnce();
    const [payload] = vi.mocked(callbacks.onInterrupt).mock.calls[0];
    expect(payload.resumable).toBe(true);
    expect(payload.value).toBe('Approve this action?');
  });

  // ── cancel() between streams resets state ────────────────────────────────
  // Note: tests that cancel() on an idle manager resets the chunk ID set,
  // allowing the same IDs to be reused in a subsequent stream.
  it('cancel() resets processedChunkIds so next stream can use the same ids', async () => {
    const sseBody = makeTokenSSE('Re-used', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch)
      .mockResolvedValueOnce(makeStreamResponse(sseBody))
      .mockResolvedValueOnce(makeStreamResponse(sseBody));

    const manager = new StreamingManager();
    const cb1 = makeCallbacks();
    await manager.stream(BASE_REQUEST, cb1);
    manager.cancel();

    const cb2 = makeCallbacks();
    await manager.stream(BASE_REQUEST, cb2);

    // chunk_id 0 was used in first stream; after cancel+reset it should work again
    expect(cb2.onToken).toHaveBeenCalledWith('Re-used', undefined);
  });

  it('includes project_id in the stream request body when provided', async () => {
    const sseBody = makeTokenSSE('Hi', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const manager = new StreamingManager();
    await manager.stream({ ...BASE_REQUEST, projectId: 'proj-1' }, makeCallbacks());

    const [, init] = vi.mocked(fetch).mock.calls[0];
    const body = JSON.parse((init as RequestInit).body as string);
    expect(body.project_id).toBe('proj-1');
  });

  it('unmarks a client-created chat after the stream HTTP response succeeds', async () => {
    markChatAsClientCreated('thread-1');
    const sseBody = makeTokenSSE('Hi', 0) + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, makeCallbacks());

    expect(isClientCreatedChat('thread-1')).toBe(false);
  });

  it.each(['HTTP error', 'network failure'])(
    'allows server hydration after a first POST ends in %s',
    async (failure) => {
      markChatAsClientCreated(BASE_REQUEST.threadId);
      if (failure === 'HTTP error') {
        vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 500 }));
      } else {
        vi.mocked(fetch).mockRejectedValueOnce(new TypeError('Failed to fetch'));
      }

      const callbacks = makeCallbacks({
        onError: vi.fn(() => {
          expect(isClientCreatedChat(BASE_REQUEST.threadId)).toBe(false);
        }),
      });
      await new StreamingManager().stream(BASE_REQUEST, callbacks);

      expect(callbacks.onError).toHaveBeenCalledOnce();
      expect(isClientCreatedChat(BASE_REQUEST.threadId)).toBe(false);
    },
  );

  it('unmarks a client-created chat when the first POST is cancelled', async () => {
    markChatAsClientCreated(BASE_REQUEST.threadId);
    vi.mocked(fetch).mockImplementationOnce(
      (_url, opts) => new Promise<Response>((_resolve, reject) => {
        opts?.signal?.addEventListener('abort', () => {
          const error = new Error('Aborted');
          error.name = 'AbortError';
          reject(error);
        });
      }),
    );

    const manager = new StreamingManager();
    const callbacks = makeCallbacks();
    const streamPromise = manager.stream(BASE_REQUEST, callbacks);
    expect(isClientCreatedChat(BASE_REQUEST.threadId)).toBe(true);
    manager.cancel();
    await streamPromise;

    expect(isClientCreatedChat(BASE_REQUEST.threadId)).toBe(false);
    expect(callbacks.onStatusChange).toHaveBeenCalledWith('cancelled');
    expect(callbacks.onError).not.toHaveBeenCalled();
  });

  it('forwards message_id from token SSE to onToken callback', async () => {
    const sseBody = makeTokenSSE('Hello', 0, 'server-msg-uuid') + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onToken).toHaveBeenCalledWith('Hello', 'server-msg-uuid');
  });

  it('forwards a thinking part from token SSE to onToken', async () => {
    const payload = { type: 'token', content: 'Let me', chunk_id: 0, message_id: 'msg-1', part: 'thinking' };
    const sseBody = `data: ${JSON.stringify(payload)}\n\n` + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onToken).toHaveBeenCalledWith('Let me', 'msg-1', 'thinking', undefined, false);
  });

  it('forwards a replaced thought as a full thought', async () => {
    const payload = { type: 'token', content: 'goodbye', chunk_id: 0, message_id: 'msg-1', part: 'thinking', replace: true };
    const sseBody = `data: ${JSON.stringify(payload)}\n\n` + 'data: [DONE]\n\n';
    vi.mocked(fetch).mockResolvedValueOnce(makeStreamResponse(sseBody));

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onToken).toHaveBeenCalledWith('goodbye', 'msg-1', 'thinking', undefined, true);
  });

  // ── Error message extraction from non-2xx JSON body ───────────────────────
  it('extracts "message" field from JSON body on non-2xx response', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Model configuration is invalid' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    const [err] = vi.mocked(callbacks.onError).mock.calls[0];
    expect(err.message).toBe('Model configuration is invalid');
  });

  it('uses "error" field from JSON body when "message" is absent', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ error: 'Upstream timeout' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    const [err] = vi.mocked(callbacks.onError).mock.calls[0];
    expect(err.message).toBe('Upstream timeout');
  });

  it('falls back to generic HTTP status message when body is not JSON', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('Bad Gateway', { status: 502 }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    const [err] = vi.mocked(callbacks.onError).mock.calls[0];
    expect(err.message).toBe('HTTP error! status: 502');
  });

  it('attaches .status to thrown error for non-2xx response with JSON body', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Model configuration is invalid' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    const [err] = vi.mocked(callbacks.onError).mock.calls[0];
    expect((err as any).status).toBe(500);
    expect(err.message).toBe('Model configuration is invalid');
  });

  it('attaches .status to error for 503 with fallback message', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('Service Unavailable', { status: 503 }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    const [err] = vi.mocked(callbacks.onError).mock.calls[0];
    expect((err as any).status).toBe(503);
    expect(err.message).toBe('HTTP error! status: 503');
  });

  it('attaches .status to error for 429 rate-limited response', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response('Too Many Requests', { status: 429 }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    const [err] = vi.mocked(callbacks.onError).mock.calls[0];
    expect((err as any).status).toBe(429);
  });

  it('prefers "message" over "error" when both are present in JSON body', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ message: 'Specific error', error: 'Generic error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const callbacks = makeCallbacks();
    const manager = new StreamingManager();
    await manager.stream(BASE_REQUEST, callbacks);

    expect(callbacks.onError).toHaveBeenCalledOnce();
    const [err] = vi.mocked(callbacks.onError).mock.calls[0];
    expect(err.message).toBe('Specific error');
  });
});

it('rejects unkeyed resumes before cancelling or sending a request', async () => {
  const manager = new StreamingManager();
  const cancel = vi.spyOn(manager, 'cancel');
  await expect(manager.stream({...BASE_REQUEST,resume:true},makeCallbacks())).rejects.toThrow('interrupt ID');
  expect(cancel).not.toHaveBeenCalled();
});
