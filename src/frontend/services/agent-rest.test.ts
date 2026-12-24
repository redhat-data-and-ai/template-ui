import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./authenticated-fetch', () => ({
  authenticatedFetch: vi.fn(),
}));

vi.mock('../lib/app-paths', () => ({
  buildAgentApiUrl: (path: string) => `/api/proxy/agent${path}`,
}));

import { authenticatedFetch } from './authenticated-fetch';
import {
  getAllThreadsByUserId,
  deleteThread,
  getThreadState,
  getThreadPendingInterrupt,
  getThreadStateAndInterrupt,
  waitUntilPaused,
} from './agent-rest';

describe('agent-rest', () => {
  beforeEach(() => {
    vi.mocked(authenticatedFetch).mockReset();
    (window as any).USER_DATA = { accessToken: 'test-token' };
  });

  describe('getAllThreadsByUserId', () => {
    it('returns thread list on success', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify([
            { thread_id: 't1', metadata: { thread_name: 'Chat 1', project_id: 'p1' }, updated_at: '2024-01-01' },
            { thread_id: 't2', metadata: { thread_name: 'Chat 2' }, created_at: '2024-01-02' },
          ]),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await getAllThreadsByUserId('user1');
      expect(result).toHaveLength(2);
      expect(result[0]).toEqual({
        id: 't1',
        title: 'Chat 1',
        messages: [],
        updatedAt: '2024-01-01',
        project_id: 'p1',
        source: null,
        workflow_name: null,
        workflow_status: null,
      });
      expect(result[1].project_id).toBeNull();
    });

    it('filters out entries without thread_id', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify([{ thread_id: 't1' }, { no_id: true }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const result = await getAllThreadsByUserId('user1');
      expect(result).toHaveLength(1);
    });

    it('returns empty array on network error', async () => {
      vi.mocked(authenticatedFetch).mockRejectedValue(new Error('network'));
      const result = await getAllThreadsByUserId('user1');
      expect(result).toEqual([]);
    });

    it('returns empty array on non-ok response', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(new Response('', { status: 500 }));
      const result = await getAllThreadsByUserId('user1');
      expect(result).toEqual([]);
    });

    it('returns empty array on invalid JSON', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response('not json', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
      );
      const result = await getAllThreadsByUserId('user1');
      expect(result).toEqual([]);
    });

    it('returns empty array when response is not an array', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify({ threads: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const result = await getAllThreadsByUserId('user1');
      expect(result).toEqual([]);
    });
  });

  describe('deleteThread', () => {
    it('returns true on successful deletion', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(new Response('', { status: 200 }));
      expect(await deleteThread('t1')).toBe(true);
    });

    it('returns true on 404 (already gone)', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(new Response('', { status: 404 }));
      expect(await deleteThread('t1')).toBe(true);
    });

    it('returns false on other errors', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(new Response('', { status: 500 }));
      expect(await deleteThread('t1')).toBe(false);
    });

    it('returns false on network error', async () => {
      vi.mocked(authenticatedFetch).mockRejectedValue(new Error('boom'));
      expect(await deleteThread('t1')).toBe(false);
    });
  });

  describe('getThreadState', () => {
    it('returns normalized messages from thread state', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [
                { type: 'human', content: 'Hello' },
                { type: 'ai', content: 'Hi there' },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(msgs).toHaveLength(2);
      expect(msgs[0].content).toBe('Hello');
    });

    it('normalizes structured content arrays', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [
                { type: 'ai', content: [{ type: 'text', text: 'Block content' }] },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(msgs[0].content).toBe('Block content');
    });

    it('throws with .status on non-ok response (error surfaces to caller)', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(new Response('', { status: 500 }));
      try {
        await getThreadState('t1');
        expect.unreachable('Expected getThreadState to throw');
      } catch (err: any) {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toContain('Thread state request failed');
        expect(err.status).toBe(500);
      }
    });

    it('extracts error message from JSON body on non-ok response', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify({ message: 'Model configuration is invalid' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      try {
        await getThreadState('t1');
        expect.unreachable('Expected getThreadState to throw');
      } catch (err: any) {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toBe('Model configuration is invalid');
        expect(err.status).toBe(500);
      }
    });

    it('returns empty array on network error', async () => {
      vi.mocked(authenticatedFetch).mockRejectedValue(new Error('boom'));
      const msgs = await getThreadState('t1');
      expect(msgs).toEqual([]);
    });

    it('returns empty array when no messages in state', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify({ values: {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const msgs = await getThreadState('t1');
      expect(msgs).toEqual([]);
    });

    it.each(['error', 'success', undefined] as const)('preserves tool result content and status %s when loading history', async (status) => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [
                {
                  type: 'ai',
                  content: '',
                  tool_calls: [{ id: 'tc1', name: 'search', args: { q: 'test' } }],
                },
                { type: 'tool', content: 'result data', tool_call_id: 'tc1', status },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(msgs).toHaveLength(1);
      expect((msgs[0] as any).tool_calls[0].content).toBe('result data');
      expect((msgs[0] as any).tool_calls[0].status).toBe(status);
    });

    it('keeps the MCP server recorded on a reloaded tool result', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [
                {
                  type: 'ai',
                  content: '',
                  tool_calls: [{ id: 'tc1', name: 'get_chunks_for_embeddings', args: {} }],
                },
                {
                  type: 'tool',
                  content: 'chunks',
                  tool_call_id: 'tc1',
                  additional_kwargs: { mcp_server: 'unstructured-mcp' },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect((msgs[0] as any).tool_calls[0].mcp_server).toBe('unstructured-mcp');
    });

    it('keeps citation pictures recorded on a reloaded tool result', async () => {
      const citation = {
        _meta: { 'example.com/type': 'citation' },
        content: [{ type: 'image', data: 'abc', mimeType: 'image/png' }],
      };
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [
                {
                  type: 'ai',
                  content: '',
                  tool_calls: [{ id: 'tc1', name: 'page-image', args: {} }],
                },
                {
                  type: 'tool',
                  content: 'summary',
                  tool_call_id: 'tc1',
                  additional_kwargs: { citation },
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect((msgs[0] as any).tool_calls[0].citation).toEqual(citation);
    });

    it('keeps think tags inside a tool result', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [
                {
                  type: 'ai',
                  content: '',
                  tool_calls: [{ id: 'tc1', name: 'search', args: {} }],
                },
                {
                  type: 'tool',
                  content: 'result <think>hidden</think> tail',
                  tool_call_id: 'tc1',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect((msgs[0] as any).tool_calls[0].content).toBe('result <think>hidden</think> tail');
    });

    it('keeps a saved thought after reload and leaves it out of the answer', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [{
                type: 'ai',
                content: [
                  { type: 'thinking', thinking: 'secret chain of thought', signature: 'sig' },
                  { type: 'text', text: 'The answer' },
                ],
              }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(msgs[0].content).toBe('The answer');
      expect((msgs[0] as { thinking?: string }).thinking).toBe('secret chain of thought');
    });

    it('keeps a raw-string list, including text after a think tag', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [{ type: 'human', content: ['result <think>hidden</think> tail'] }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(msgs[0].content).toBe('result <think>hidden</think> tail');
    });

    it('does not strip a think tag out of a human message', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [{ type: 'human', content: 'hello <think>rest' }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(msgs[0].content).toBe('hello <think>rest');
      expect((msgs[0] as { thinking?: string }).thinking).toBeUndefined();
    });

    it('normalizes object content to JSON string', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [{ type: 'ai', content: { key: 'value' } }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(msgs[0].content).toBe('{"key":"value"}');
    });

    it('normalizes null content to string representation', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: {
              messages: [{ type: 'ai', content: null }],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const msgs = await getThreadState('t1');
      expect(typeof msgs[0].content).toBe('string');
    });
  });

  describe('getThreadPendingInterrupt', () => {
    it('returns interrupt when tasks have interrupts', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            tasks: [
              { interrupts: [{ value: 'Please confirm', resumable: true }] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await getThreadPendingInterrupt('t1');
      expect(result).toEqual({ value: 'Please confirm', resumable: true });
    });

    it('returns resumable: true when resumable is not explicitly false', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            tasks: [
              { interrupts: [{ value: 'confirm' }] },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await getThreadPendingInterrupt('t1');
      expect(result?.resumable).toBe(true);
    });

    it('returns null when no interrupts', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify({ tasks: [{ interrupts: [] }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      expect(await getThreadPendingInterrupt('t1')).toBeNull();
    });

    it('returns null on failure', async () => {
      vi.mocked(authenticatedFetch).mockRejectedValue(new Error('boom'));
      expect(await getThreadPendingInterrupt('t1')).toBeNull();
    });

    it('returns null when tasks is not an array', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify({}), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      expect(await getThreadPendingInterrupt('t1')).toBeNull();
    });

    it('throws with .status on non-ok HTTP response', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify({ message: 'Agent not found' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      try {
        await getThreadPendingInterrupt('t1');
        expect.unreachable('Expected getThreadPendingInterrupt to throw');
      } catch (err: any) {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toBe('Agent not found');
        expect(err.status).toBe(404);
      }
    });
  });

  describe('getThreadStateAndInterrupt', () => {
    it('returns both messages and interrupt', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: { messages: [{ type: 'ai', content: 'response' }] },
            tasks: [{ interrupts: [{ value: 'confirm', resumable: false }] }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await getThreadStateAndInterrupt('t1');
      expect(result.messages).toHaveLength(1);
      expect(result.interrupt).toEqual({ value: 'confirm', resumable: false });
    });

    it('rejects an unavailable state instead of treating it as no pending interrupts', async () => {
      vi.mocked(authenticatedFetch).mockRejectedValue(new Error('boom'));
      await expect(getThreadStateAndInterrupt('t1')).rejects.toThrow('Unable to refresh thread state');
    });

    it('returns messages with null interrupt when no tasks', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            values: { messages: [{ type: 'human', content: 'hi' }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      );

      const result = await getThreadStateAndInterrupt('t1');
      expect(result.messages).toHaveLength(1);
      expect(result.interrupt).toBeNull();
    });

    it('throws with .status on non-ok HTTP response', async () => {
      vi.mocked(authenticatedFetch).mockResolvedValue(
        new Response(JSON.stringify({ message: 'Internal server error' }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      try {
        await getThreadStateAndInterrupt('t1');
        expect.unreachable('Expected getThreadStateAndInterrupt to throw');
      } catch (err: any) {
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toBe('Internal server error');
        expect(err.status).toBe(500);
      }
    });

    it('rejects network errors so reconciliation cannot silently succeed', async () => {
      vi.mocked(authenticatedFetch).mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(getThreadStateAndInterrupt('t1')).rejects.toThrow('Unable to refresh thread state');
    });
  });
});


describe('pending interrupt collection', () => {
  it('preserves IDs from every task and deduplicates repeated IDs', async () => {
    const a = {id:'a',value:'Approve A',resumable:true};
    const b = {id:'b',value:'Approve B',resumable:true};
    vi.mocked(authenticatedFetch).mockResolvedValueOnce(new Response(JSON.stringify({tasks:[{interrupts:[a]},{interrupts:[b,a]}]})));
    const state = await getThreadStateAndInterrupt('multiple');
    expect(state.interrupts).toEqual([a,b]);
    expect(state.interrupt).toEqual(a);
  });
});

describe('waitUntilPaused', () => {
  it('keeps looking until the thread is interrupted', async () => {
    vi.useFakeTimers();
    const read = vi.fn()
      .mockResolvedValueOnce('busy')
      .mockResolvedValueOnce('interrupted');
    const pending = waitUntilPaused(read);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('waits until the previous step is gone', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue('interrupted');
    const active = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const pending = waitUntilPaused(read, () => false, active);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe(true);
    expect(active).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('keeps waiting when the run lookup fails', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue('interrupted');
    const active = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(false);
    const pending = waitUntilPaused(read, () => false, active);
    await vi.advanceTimersByTimeAsync(500);
    await expect(pending).resolves.toBe(true);
    expect(active).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('keeps looking when the thread status and runs cannot be read', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue(null);
    const pending = waitUntilPaused(read, () => false, async () => null);
    await vi.advanceTimersByTimeAsync(110_000);
    await expect(pending).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(30);
    vi.useRealTimers();
  });

  it('waits longer after the first miss', async () => {
    vi.useFakeTimers();
    const read = vi.fn()
      .mockResolvedValueOnce('busy')
      .mockResolvedValueOnce('busy')
      .mockResolvedValueOnce('interrupted');
    const pending = waitUntilPaused(read);
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it('treats an error thread with no active run as paused', async () => {
    const read = vi.fn().mockResolvedValue('error');
    await expect(waitUntilPaused(read, () => false, async () => false)).resolves.toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting when an error thread still has an active run', async () => {
    vi.useFakeTimers();
    const read = vi.fn().mockResolvedValue('error');
    const pending = waitUntilPaused(read, () => false, async () => true);
    await vi.advanceTimersByTimeAsync(110_000);
    await expect(pending).resolves.toBe(false);
    expect(read).toHaveBeenCalledTimes(30);
    vi.useRealTimers();
  });

  it('stops when the page has moved on', async () => {
    const read = vi.fn().mockResolvedValue('busy');
    await expect(waitUntilPaused(read, () => true)).resolves.toBe(false);
    expect(read).not.toHaveBeenCalled();
  });
});
