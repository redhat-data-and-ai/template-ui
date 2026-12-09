import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';

// The real auth-check plugin rewrites the session (dummy user, gateway headers,
// consent). These tests drive the proxy's own token/identity handling, so the
// session is injected directly by an onRequest hook instead.
vi.mock('../plugins/auth-check.plugin.js', async () => {
  const fp = (await import('fastify-plugin')).default;
  return { default: fp(async () => {}) };
});

// Each test gets a deep copy of the settings: mutating the cached object
// would write through to the module's shared DEFAULTS.
const settingsState = vi.hoisted(() => ({ current: undefined as any }));
vi.mock('../utils/settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/settings.js')>();
  return { ...actual, getSettings: () => settingsState.current ?? actual.getSettings() };
});

import { proxyRoutes, invalidateThreadStateCache } from './proxy.router';
import { getSettings, resetSettings } from '../utils/settings.js';

const AGENT = 'http://agent.test';

// ── Helpers ───────────────────────────────────────────────────────────────────

type FetchCall = { url: string; init: RequestInit };
type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

/** SSE body delivered in chunks cut at the given byte offsets (can split UTF-8 sequences). */
function sseResponse(body: string, cuts: number[] = [], opts: { failAfter?: number } = {}): Response {
  const bytes = new TextEncoder().encode(body);
  const ends = [...cuts.filter((c) => c > 0 && c < bytes.length), bytes.length].sort((a, b) => a - b);
  let pos = 0;
  let i = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (opts.failAfter !== undefined && i === opts.failAfter) {
        controller.error(new Error('ECONNRESET'));
        return;
      }
      if (i >= ends.length) {
        controller.close();
        return;
      }
      const end = ends[i++];
      controller.enqueue(bytes.slice(pos, end));
      pos = end;
    },
  });
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

/** Cut a string into byte chunks of `size` (forces segment/line/UTF-8 boundary splits). */
function everyN(body: string, size: number): number[] {
  const len = new TextEncoder().encode(body).length;
  const cuts: number[] = [];
  for (let c = size; c < len; c += size) cuts.push(c);
  return cuts;
}

function ev(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
}

let calls: FetchCall[] = [];

/** Route fetches: thread creation, run stream, state fallback, plus anything else. */
function stubAgent(handlers: {
  thread?: Handler | Response[];
  run?: Handler;
  state?: Handler;
  other?: Handler;
}) {
  let threadIdx = 0;
  const mock = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith('/threads') && init.method === 'POST') {
      if (Array.isArray(handlers.thread)) return handlers.thread[threadIdx++] ?? json({});
      return handlers.thread ? handlers.thread(url, init) : json({ thread_id: 't' });
    }
    if (url.includes('/runs/stream')) {
      return handlers.run ? handlers.run(url, init) : sseResponse('');
    }
    if (/\/threads\/[^/]+\/state$/.test(url) && init.method === 'GET' && handlers.state) {
      return handlers.state(url, init);
    }
    if (handlers.other) return handlers.other(url, init);
    return json({}, 404);
  });
  vi.stubGlobal('fetch', mock);
  return mock;
}

type SessionLike = Record<string, any> | undefined;
let session: SessionLike;

async function buildApp(sso?: { getNewAccessTokenUsingRefreshToken: (...a: any[]) => any }): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  app.decorateRequest('session', null as any);
  app.decorateRequest('requestId', '');
  app.addHook('onRequest', async (req) => {
    (req as any).session = session;
    (req as any).requestId = 'req-1';
  });
  if (sso) app.decorate('redhatSSO', sso as any);
  await app.register(proxyRoutes, { prefix: '/api' });
  await app.ready();
  return app;
}

function dataFrames(body: string): any[] {
  return body
    .split('\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)));
}

function textOf(frames: any[]): string {
  return frames.filter((f) => f.type === 'token' && f.part !== 'thinking').map((f) => f.content).join('');
}

async function stream(app: FastifyInstance, payload: Record<string, unknown> = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/proxy/agent/v1/stream',
    payload: { message: 'hi', thread_id: 'th-1', ...payload },
  });
}

function namedError(name: string): Error {
  const e = new Error(name);
  e.name = name;
  return e;
}

beforeEach(() => {
  calls = [];
  session = undefined;
  process.env.AUTH_ENABLED = 'false';
  delete process.env.AGENT_HOST;
  settingsState.current = undefined;
  resetSettings();
  settingsState.current = structuredClone(getSettings());
  const cfg = getSettings();
  cfg.agent.endpoint = AGENT;
  cfg.agent.timeout_ms = 5000;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.AUTH_ENABLED;
  resetSettings();
});

// ── Streaming relay ───────────────────────────────────────────────────────────

describe('POST /proxy/agent/v1/stream — SSE relay', () => {
  it('reassembles events split at awkward byte boundaries (mid-line, mid-UTF-8)', async () => {
    const body =
      ev('metadata', { run_id: 'run-9' }) +
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: 'Héllo' }, {}]) +
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: 'Héllo wörld ✓' }, {}]) +
      ev('end', 'null');
    stubAgent({ run: () => sseResponse(body, everyN(body, 7)), state: () => json({}, 404) });
    const app = await buildApp();

    const res = await stream(app);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.headers['x-request-id']).toBe('req-1');
    const frames = dataFrames(res.body);
    expect(frames[0]).toEqual({
      type: 'metadata',
      content: { run_id: 'run-9', trace_id: 'run-9', thread_id: 'th-1' },
    });
    const tokens = frames.filter((f) => f.type === 'token');
    expect(tokens.map((t) => t.content)).toEqual(['Héllo', ' wörld ✓']);
    expect(tokens.every((t) => t.message_id === 'm1' && t.part === 'text')).toBe(true);
    expect(frames.some((f) => f.type === 'error')).toBe(false);
    expect(res.body.endsWith('data: [DONE]\n\n')).toBe(true);
    await app.close();
  });

  it('builds a run request with human input, config identity and SSE accept header', async () => {
    stubAgent({ run: () => sseResponse(''), state: () => json({}, 500) });
    session = { user: { preferred_username: 'alice' } };
    const app = await buildApp();

    await stream(app, { message: 'question', project_id: 'proj-1' });

    const thread = calls.find((c) => c.url === `${AGENT}/threads`)!;
    expect(JSON.parse(String(thread.init.body))).toEqual({
      threadId: 'th-1',
      metadata: { user_identity: 'alice', project_id: 'proj-1' },
      ifExists: 'do_nothing',
    });
    const run = calls.find((c) => c.url === `${AGENT}/threads/th-1/runs/stream`)!;
    const headers = run.init.headers as Record<string, string>;
    expect(headers.Accept).toBe('text/event-stream');
    expect(headers['X-User-ID']).toBe('alice');
    const runBody = JSON.parse(String(run.init.body));
    expect(runBody.input.messages[0]).toMatchObject({ role: 'human', content: 'question' });
    expect(runBody.command).toBeUndefined();
    expect(runBody.config.configurable).toEqual({ user_id: 'alice', interactive: true });
    await app.close();
  });

  it('sends a resume command instead of input when resume=true', async () => {
    stubAgent({ run: () => sseResponse(''), state: () => json({}, 404) });
    const app = await buildApp();

    await stream(app, { message: { decision: 'approve' }, resume: true });

    const run = calls.find((c) => c.url.includes('/runs/stream'))!;
    const runBody = JSON.parse(String(run.init.body));
    expect(runBody.command).toEqual({ resume: { decision: 'approve' } });
    expect(runBody.input).toBeUndefined();
    await app.close();
  });

  it('emits thinking deltas from reasoning kwargs and replaces a thought that changed', async () => {
    const body =
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: '', additional_kwargs: { reasoning_content: 'Let me' } }]) +
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: '', additional_kwargs: { reasoning_content: 'Let me think' } }]) +
      // Same thinking again — no new delta.
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: '', additional_kwargs: { reasoning: 'Let me think' } }]) +
      // Block content: thought diverges from the prior text → replace.
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: [{ type: 'thinking', thinking: 'Different' }, { type: 'text', text: 'Answer' }] }]);
    stubAgent({ run: () => sseResponse(body, everyN(body, 13)), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body);
    const thinking = frames.filter((f) => f.part === 'thinking');

    expect(thinking).toEqual([
      expect.objectContaining({ content: 'Let me', message_id: 'm1' }),
      expect.objectContaining({ content: ' think', message_id: 'm1' }),
      expect.objectContaining({ content: 'Different', replace: true, message_id: 'm1' }),
    ]);
    expect(thinking[0]).not.toHaveProperty('replace');
    expect(textOf(frames)).toBe('Answer');
    await app.close();
  });

  it('omits message_id on deltas when the message has no id', async () => {
    const body =
      ev('messages/partial', [{ type: 'ai', content: '<think>hmm</think>', additional_kwargs: {} }]) +
      ev('messages/partial', [{ type: 'ai', content: [{ type: 'reasoning', reasoning: 'why' }, { type: 'text', text: 'ok' }] }]);
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body);
    const tokens = frames.filter((f) => f.type === 'token');

    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((t) => !('message_id' in t))).toBe(true);
    expect(tokens.find((t) => t.part === 'thinking')?.content).toBe('why');
    await app.close();
  });

  it('flushes a messages/complete answer that was never streamed as partials', async () => {
    const body = ev('messages/complete', [{ id: 'm1', type: 'ai', content: 'Full answer' }]);
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body);
    const tokens = frames.filter((f) => f.type === 'token');

    // Emitted once, as a streamed text delta; nothing re-flushed afterwards.
    expect(tokens).toEqual([expect.objectContaining({ content: 'Full answer', part: 'text', message_id: 'm1' })]);
    await app.close();
  });

  it('suppresses a repeated message id and id-less echoes of completed text', async () => {
    const body =
      ev('messages/complete', [{ id: 'm1', type: 'ai', content: 'Done.' }]) +
      // Agent replays the completed message (same id) — ignore.
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: 'Done. again' }]) +
      ev('messages/complete', [{ id: 'm1', type: 'ai', content: 'Done.' }]) +
      // Id-less echo of the completed text — ignore.
      ev('messages/partial', [{ type: 'ai', content: 'Done' }]) +
      // The id-less message grows past the completed text — emit only the delta.
      ev('messages/partial', [{ type: 'ai', content: 'Done and more' }]);
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body);

    expect(textOf(frames)).toBe('Done. and more');
    await app.close();
  });

  it('does not flush a buffered partial that echoes completed text', async () => {
    // Complete emits "Answer" while text tokens were never emitted via the
    // partial path for this message — the flush must not repeat it either.
    const body =
      ev('messages/complete', [{ id: 'm1', type: 'ai', content: 'Answer' }]) +
      ev('messages/complete', [{ id: 'm1', type: 'ai', content: 'Answer' }]);
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body);
    expect(frames.filter((f) => f.type === 'token').map((f) => f.content)).toEqual(['Answer']);
    await app.close();
  });

  it('flushes buffered text as a single token when it was only seen alongside tool calls', async () => {
    // A partial with tool calls updates the buffered text but never emits
    // a text delta (uiChunks are empty but text is "carried").
    const body =
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: 'Calling a tool', tool_calls: [{ name: 'x', args: {}, id: 'c1' }] }]);
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body);

    expect(textOf(frames)).toBe('Calling a tool');
    await app.close();
  });

  it('translates tool calls from updates and dedupes the messages/complete fallback', async () => {
    const aiMsg = {
      id: 'ai-1',
      type: 'AIMessage',
      content: '',
      tool_calls: [
        { name: 'task', args: { subagent_type: 'researcher', q: 1 }, id: 'tc-1' },
        { name: 'search' },
      ],
    };
    const toolMsg = {
      type: 'tool',
      content: [{ type: 'text', text: 'result' }, 'tail', { type: 'image' }],
      tool_call_id: 'tc-1',
      name: 'task',
      artifact: { mcp_app: { resourceUri: 'ui://chart' } },
    };
    const body =
      ev('updates', { agent: { messages: [aiMsg, null] }, tools: [toolMsg], other: 'skip' }) +
      ev('messages/complete', [aiMsg]) +
      ev('messages/complete', [toolMsg]) +
      ev('updates', { tools: { messages: [toolMsg] } });
    stubAgent({ run: () => sseResponse(body, everyN(body, 31)), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body).filter((f) => f.type === 'message');

    expect(frames).toHaveLength(2);
    expect(frames[0].content).toEqual({
      type: 'ai',
      content: '',
      id: 'ai-1',
      tool_calls: [
        { name: 'researcher', args: { subagent_type: 'researcher', q: 1 }, id: 'tc-1' },
        { name: 'search', args: {}, id: '' },
      ],
    });
    expect(frames[1].content).toEqual({
      type: 'tool',
      content: 'resulttail',
      tool_call_id: 'tc-1',
      name: 'task',
      artifact: { mcp_app: { resourceUri: 'ui://chart' } },
      mcpApp: { resourceUri: 'ui://chart' },
    });
    await app.close();
  });

  it('handles id-less update messages, function_call kwargs and tool fallbacks in complete events', async () => {
    const body =
      ev('updates', { agent: { messages: [{ type: 'ai', content: '', tool_calls: [{ name: 'a', args: {}, id: 'x' }] }] } }) +
      ev('messages/complete', [{ id: 'fc-1', content: '', additional_kwargs: { function_call: { name: 'lookup', arguments: '{"k":2}' } } }]) +
      ev('messages/complete', [{ type: 'ai', content: '', additional_kwargs: { function_call: { name: 'bad', arguments: '{not json' } } }]) +
      ev('messages/complete', [{ type: 'ai', content: '', additional_kwargs: { function_call: { name: 'obj', arguments: { z: 1 } } } }]) +
      ev('messages/complete', [{ type: 'toolmessage', content: { raw: true }, mcpApp: { resourceUri: 'ui://a' } }]) +
      ev('messages/complete', [{ type: 'tool', content: null, tool_call_id: 'y', status: 'error', response_metadata: { mcp_app: { resourceUri: 7 } } }]);
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body).filter((f) => f.type === 'message');
    const contents = frames.map((f) => f.content);

    expect(contents[0].id).toMatch(/^ai-upd-/);
    expect(contents[1]).toMatchObject({ id: 'fc-1', tool_calls: [{ name: 'lookup', args: { k: 2 }, id: 'fc-1' }] });
    expect(contents[2]).toMatchObject({ tool_calls: [{ name: 'bad', args: {}, id: '' }] });
    expect(contents[2].id).toMatch(/^ai-/);
    expect(contents[3]).toMatchObject({ tool_calls: [{ name: 'obj', args: { z: 1 } }] });
    expect(contents[4]).toEqual({
      type: 'tool',
      content: '{"raw":true}',
      tool_call_id: '',
      name: 'unknown',
      mcpApp: { resourceUri: 'ui://a' },
    });
    // Second tool message with the same (empty→'y') id is distinct; status forwarded, invalid mcpApp ignored.
    expect(contents[5]).toEqual({ type: 'tool', content: '""', tool_call_id: 'y', name: 'unknown', status: 'error' });
    await app.close();
  });

  it('relays mcp_status events by event type and by payload type', async () => {
    const body =
      ev('mcp_status', { server: 'a', state: 'connected' }) +
      ev('custom', { type: 'mcp_status', server: 'b' });
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const res = await stream(app);
    const statusEvents = res.body.split('\n\n').filter((s) => s.startsWith('event: mcp_status'));

    expect(statusEvents).toEqual([
      'event: mcp_status\ndata: {"server":"a","state":"connected"}',
      'event: mcp_status\ndata: {"type":"mcp_status","server":"b"}',
    ]);
    await app.close();
  });

  it('skips blank, data-less, unparseable and non-object events without breaking the stream', async () => {
    const body =
      '\n\n' +
      'event: messages/partial\n\n' +
      ev('metadata', '{broken') +
      ev('metadata', [1, 2]) +
      ev('metadata', {}) +
      ev('messages/partial', '{broken') +
      ev('messages/partial', []) +
      ev('messages/partial', ['not-an-object']) +
      ev('messages/complete', [null]) +
      ev('messages/complete', [{ id: 'h1', type: 'human', content: 'user echo' }]) +
      ev('messages/complete', [{ id: 'h1', type: 'ai', content: '' }]) +
      ev('updates', null) +
      ev('updates', [1]) +
      ev('unknown', { a: 1 }) +
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: 'ok' }]) +
      'event: messages/partial\ndata: [{"id":"m1","type":"ai","content":"ok!"}]'; // trailing, no terminator
    stubAgent({ run: () => sseResponse(body, everyN(body, 5)), state: () => json({}, 404) });
    const app = await buildApp();

    const frames = dataFrames((await stream(app)).body);

    // Array metadata is not a plain object → no frame; {} → empty run id.
    expect(frames.filter((f) => f.type === 'metadata')).toEqual([
      { type: 'metadata', content: { run_id: '', trace_id: '', thread_id: 'th-1' } },
    ]);
    // Unterminated trailing segment is never processed.
    expect(textOf(frames)).toBe('ok');
    expect(frames.some((f) => f.type === 'error')).toBe(false);
    await app.close();
  });

  it('resets per-message state when a new message id starts', async () => {
    const body =
      ev('messages/partial', [{ id: 'm1', type: 'ai', content: 'First' }]) +
      ev('messages/partial', [{ id: 'm2', type: 'ai', content: 'Se' }]) +
      ev('messages/partial', [{ id: 'm2', type: 'ai', content: 'Second' }]);
    stubAgent({ run: () => sseResponse(body), state: () => json({}, 404) });
    const app = await buildApp();

    const tokens = dataFrames((await stream(app)).body).filter((f) => f.type === 'token');

    expect(tokens.map((t) => [t.message_id, t.content])).toEqual([
      ['m1', 'First'],
      ['m2', 'Se'],
      ['m2', 'cond'],
    ]);
    await app.close();
  });
});

// ── Interrupts ────────────────────────────────────────────────────────────────

describe('POST /proxy/agent/v1/stream — HITL interrupts', () => {
  it('emits stream interrupts and only adds unseen ones from thread state', async () => {
    const body = ev('updates', {
      __interrupt__: [
        { id: 'i-1', value: { q: 'approve?' } },
        { value: 'no id', resumable: false },
        'junk',
      ],
    });
    stubAgent({
      run: () => sseResponse(body),
      state: () =>
        json({
          tasks: [
            { interrupts: [{ id: 'i-1', value: 'dup' }, { id: 'i-2' }, { value: 'id-less dup' }] },
            { interrupts: 'nope' },
            null,
          ],
        }),
    });
    const app = await buildApp();

    const interrupts = dataFrames((await stream(app)).body).filter((f) => f.type === 'interrupt');

    expect(interrupts.map((f) => f.content)).toEqual([
      { id: 'i-1', value: { q: 'approve?' }, resumable: true },
      { value: 'no id', resumable: false },
      { id: 'i-2', value: null, resumable: true },
    ]);
    await app.close();
  });

  it('emits id-less state interrupts when the stream carried none', async () => {
    stubAgent({
      run: () => sseResponse(ev('updates', { __interrupt__: 'not-array' })),
      state: () => json({ tasks: [{ interrupts: [{ value: 'pending', resumable: false }] }] }),
    });
    const app = await buildApp();

    const interrupts = dataFrames((await stream(app)).body).filter((f) => f.type === 'interrupt');

    expect(interrupts.map((f) => f.content)).toEqual([{ value: 'pending', resumable: false }]);
    await app.close();
  });

  it('tolerates a thread state without tasks', async () => {
    stubAgent({ run: () => sseResponse(''), state: () => json({ values: {} }) });
    const app = await buildApp();

    const res = await stream(app);

    expect(dataFrames(res.body)).toEqual([]);
    expect(res.body).toContain('data: [DONE]');
    await app.close();
  });

  it('still finishes the stream when the thread state lookup throws', async () => {
    stubAgent({ run: () => sseResponse(''), state: () => Promise.reject(new Error('down')) });
    const app = await buildApp();

    const res = await stream(app);

    expect(res.statusCode).toBe(200);
    expect(res.body.endsWith('data: [DONE]\n\n')).toBe(true);
    await app.close();
  });
});

// ── Stream failure paths ──────────────────────────────────────────────────────

describe('POST /proxy/agent/v1/stream — failures', () => {
  it('signals an error frame when the agent connection drops mid-stream', async () => {
    const body = ev('messages/partial', [{ id: 'm1', type: 'ai', content: 'partial' }]);
    stubAgent({ run: () => sseResponse(body, [], { failAfter: 1 }), state: () => json({}, 404) });
    const app = await buildApp();

    const res = await stream(app);
    const frames = dataFrames(res.body);

    expect(textOf(frames)).toBe('partial');
    expect(frames.at(-1)).toMatchObject({
      type: 'error',
      message: 'Agent connection lost during streaming. Recovery in progress.',
    });
    expect(res.body.endsWith('data: [DONE]\n\n')).toBe(true);
    await app.close();
  });

  it('retries thread creation once on 401 and continues when the retry succeeds', async () => {
    stubAgent({
      thread: [json({ error: 'expired' }, 401), json({ ok: true })],
      run: () => sseResponse(ev('messages/partial', [{ id: 'm', type: 'ai', content: 'hi' }])),
      state: () => json({}, 404),
    });
    const app = await buildApp();

    const res = await stream(app);

    expect(res.statusCode).toBe(200);
    expect(calls.filter((c) => c.url === `${AGENT}/threads`)).toHaveLength(2);
    expect(textOf(dataFrames(res.body))).toBe('hi');
    await app.close();
  });

  it('returns the agent status when thread creation still fails after the 401 retry', async () => {
    stubAgent({ thread: [json({}, 401), json({}, 401)] });
    const app = await buildApp();

    const res = await stream(app);

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Thread creation failed' });
    expect(calls.some((c) => c.url.includes('/runs/stream'))).toBe(false);
    await app.close();
  });

  it.each([
    ['string detail', json({ detail: 'Rate limited' }, 429), 429, 'Rate limited'],
    ['non-string detail', json({ detail: [{ msg: 'x' }] }, 422), 422, 'Agent request failed'],
    ['non-JSON body', new Response('<html>bad gateway</html>', { status: 502 }), 502, 'Agent request failed'],
  ])('maps a run start failure with %s', async (_label, resp, status, error) => {
    stubAgent({ run: () => resp });
    const app = await buildApp();

    const res = await stream(app);

    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ error, status });
    await app.close();
  });

  it.each([
    ['TimeoutError', 'timed out'],
    ['TypeError', 'generic failure'],
  ])('returns 502 when the agent fetch rejects with %s (%s)', async (name) => {
    stubAgent({ thread: () => Promise.reject(namedError(name)) });
    const app = await buildApp();

    const res = await stream(app);

    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Failed to connect to agent service' });
    await app.close();
  });

  it('treats an AbortError as a client disconnect: no 502 and no run is started', async () => {
    stubAgent({ thread: () => Promise.reject(namedError('AbortError')) });
    const app = await buildApp();

    const res = await stream(app);

    // The handler sends nothing, so Fastify falls back to an empty 200.
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    expect(calls.some((c) => c.url.includes('/runs/stream'))).toBe(false);
    await app.close();
  });

  it('ends the hijacked response when the run has no body after headers were sent', async () => {
    stubAgent({ run: () => new Response(null, { status: 200 }) });
    const app = await buildApp();

    const res = await stream(app);

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.body).toBe('');
    await app.close();
  });

  it('stops relaying and skips the finish phase when the client disconnects', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    stubAgent({
      run: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(ev('messages/partial', [{ id: 'm', type: 'ai', content: 'first' }])));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
      state: () => json({}),
    });
    const app = await buildApp();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;

    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/proxy/agent/v1/stream', method: 'POST', headers: { 'content-type': 'application/json' } },
        (res) => {
          res.once('data', (chunk: Buffer) => {
            expect(chunk.toString()).toContain('"content":"first"');
            req.destroy();
            resolve();
          });
        },
      );
      req.on('error', () => {});
      req.once('timeout', reject);
      req.end(JSON.stringify({ message: 'hi', thread_id: 'th-1' }));
    });

    await vi.waitFor(() => expect(cancelled).toBe(true));
    // Finish phase (thread-state interrupt fallback) never runs for a gone client.
    expect(calls.some((c) => c.url.endsWith('/state'))).toBe(false);
    await app.close();
  });

  it('rejects a non-string project_id before contacting the agent', async () => {
    const mock = stubAgent({});
    const app = await buildApp();

    const res = await stream(app, { project_id: 42 });

    expect(res.statusCode).toBe(400);
    expect(mock).not.toHaveBeenCalled();
    await app.close();
  });

  it('rejects malformed JSON request bodies without contacting the agent', async () => {
    const mock = stubAgent({});
    const app = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/proxy/agent/v1/stream',
      headers: { 'content-type': 'application/json' },
      payload: '{nope',
    });

    // The custom parser forwards the raw SyntaxError (no statusCode), so
    // Fastify answers 500 rather than the 400 its default parser would give.
    expect(res.statusCode).toBe(500);
    expect(mock).not.toHaveBeenCalled();
    await app.close();
  });
});

// ── Token handling ────────────────────────────────────────────────────────────

describe('session tokens', () => {
  const future = () => Date.now() + 3_600_000;

  it('forwards a fresh access token and refresh token to the agent', async () => {
    session = { token: { access_token: 'acc', refresh_token: 'ref', expires_at: future() } };
    stubAgent({ run: () => sseResponse(''), state: () => json({}, 404) });
    const app = await buildApp();

    await stream(app);

    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer acc');
    expect(headers['X-Refresh-Token']).toBe('ref');
    await app.close();
  });

  it('refreshes an expiring token via SSO and saves it to the session', async () => {
    session = { token: { access_token: 'old', refresh_token: 'r1', expires_at: Date.now() + 1_000 } };
    const sso = {
      getNewAccessTokenUsingRefreshToken: vi.fn().mockResolvedValue({ token: { access_token: 'new' } }),
    };
    stubAgent({ other: () => json({ ok: 1 }) });
    const app = await buildApp(sso);

    const res = await app.inject({ method: 'GET', url: '/api/proxy/agent/assistants' });

    expect(res.statusCode).toBe(200);
    expect(sso.getNewAccessTokenUsingRefreshToken).toHaveBeenCalledWith(expect.objectContaining({ access_token: 'old' }), {});
    expect(session!.token).toEqual({ access_token: 'new' });
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer new');
    expect(headers).not.toHaveProperty('X-Refresh-Token');
    await app.close();
  });

  it('keeps the existing token when it has expired but no SSO plugin is registered', async () => {
    session = { token: { access_token: 'stale' } };
    stubAgent({ other: () => json({}) });
    const app = await buildApp();

    await app.inject({ method: 'GET', url: '/api/proxy/agent/assistants' });

    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer stale');
    await app.close();
  });

  it.each([
    ['stream', 'POST', '/api/proxy/agent/v1/stream', { message: 'x', thread_id: 't' }],
    ['pass-through', 'GET', '/api/proxy/agent/assistants', undefined],
    ['mcp forward', 'POST', '/api/proxy/agent/mcp/m/tools/list', {}],
    ['feedback', 'POST', '/api/proxy/agent/feedback', { score: 1 }],
    ['one-time token', 'POST', '/api/auth/generate-one-time-token', undefined],
  ])('returns 401 session_expired from %s when the refresh fails', async (_l, method, url, payload) => {
    session = { token: { access_token: 'old', expires_at: new Date(Date.now() - 1000).toISOString() } };
    const sso = { getNewAccessTokenUsingRefreshToken: vi.fn().mockRejectedValue(new Error('invalid_grant')) };
    const mock = stubAgent({});
    const app = await buildApp(sso);

    const res = await app.inject({ method: method as 'GET' | 'POST', url, ...(payload ? { payload } : {}) });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'session_expired', message: 'Token refresh failed. Please log in again.' });
    expect(mock).not.toHaveBeenCalled();
    await app.close();
  });

  it.each([
    ['stream', 'POST', '/api/proxy/agent/v1/stream', { message: 'x', thread_id: 't' }],
    ['pass-through', 'GET', '/api/proxy/agent/assistants', undefined],
    ['one-time token', 'POST', '/api/auth/generate-one-time-token', undefined],
  ])('returns 401 from %s when auth is enabled and there is no token', async (_l, method, url, payload) => {
    process.env.AUTH_ENABLED = 'true';
    const mock = stubAgent({});
    const app = await buildApp();

    const res = await app.inject({ method: method as 'GET' | 'POST', url, ...(payload ? { payload } : {}) });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Not authenticated' });
    expect(mock).not.toHaveBeenCalled();
    await app.close();
  });

  it('generate-one-time-token returns the session token, or empty when auth is off', async () => {
    stubAgent({});
    const app = await buildApp();

    session = { token: { access_token: 'tok', expires_at: future() } };
    const withToken = await app.inject({ method: 'POST', url: '/api/auth/generate-one-time-token' });
    session = undefined;
    const without = await app.inject({ method: 'POST', url: '/api/auth/generate-one-time-token' });

    expect(withToken.json()).toEqual({ token: 'tok' });
    expect(without.json()).toEqual({ token: '' });
    await app.close();
  });
});

// ── JSON forwarding (MCP Apps) ────────────────────────────────────────────────

describe('MCP Apps forwarding', () => {
  it.each([
    'resources/list',
    'resources/templates/list',
    'tools/list',
  ])('%s rejects a non-string cursor and forwards an empty body without one', async (op) => {
    stubAgent({ other: () => json({ items: [] }) });
    const app = await buildApp();

    const bad = await app.inject({ method: 'POST', url: `/api/proxy/agent/mcp/srv/${op}`, payload: { cursor: 5 } });
    const good = await app.inject({ method: 'POST', url: `/api/proxy/agent/mcp/srv/${op}` });

    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('cursor must be a string when provided');
    expect(good.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${AGENT}/mcp/srv/${op}`);
    expect(calls[0].init.body).toBe('{}');
    await app.close();
  });

  it('tools/list forwards a cursor, URL-encodes the server name and query string', async () => {
    stubAgent({ other: () => json({ tools: [] }) });
    const app = await buildApp();

    await app.inject({
      method: 'POST',
      url: '/api/proxy/agent/mcp/my%20srv/tools/list?x=1',
      payload: { cursor: 'c2' },
    });

    expect(calls[0].url).toBe(`${AGENT}/mcp/my%20srv/tools/list?x=1`);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ cursor: 'c2' });
    await app.close();
  });

  it.each([
    [null, 400],
    [[1, 2], 400],
    ['str', 400],
  ])('tools/call rejects arguments=%j', async (args, status) => {
    stubAgent({});
    const app = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/proxy/agent/mcp/srv/tools/call',
      payload: { name: 'tool', arguments: args },
    });

    expect(res.statusCode).toBe(status);
    expect(res.json().error).toBe('arguments must be a JSON object when provided');
    await app.close();
  });

  it('tools/call defaults arguments to {} and mirrors status, content type and Retry-After', async () => {
    stubAgent({ other: () => new Response('slow down', { status: 429, headers: { 'retry-after': '7' } }) });
    const app = await buildApp();

    const res = await app.inject({
      method: 'POST',
      url: '/api/proxy/agent/mcp/srv/tools/call',
      headers: { 'x-trace-id': 'trace-abc' },
      payload: { name: 'tool' },
    });

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('7');
    expect(res.headers['x-trace-id']).toBe('trace-abc');
    expect(res.body).toBe('slow down');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ name: 'tool', arguments: {} });
    expect((calls[0].init.headers as Record<string, string>)['X-Trace-ID']).toBe('trace-abc');
    await app.close();
  });

  it('returns 502 when forwarding to the agent throws', async () => {
    stubAgent({ other: () => Promise.reject(namedError('TimeoutError')) });
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/api/proxy/agent/mcp/srv/resources/read', payload: { uri: 'ui://x' } });

    expect(res.statusCode).toBe(502);
    expect(res.json()).toEqual({ error: 'Failed to connect to agent service' });
    await app.close();
  });
});

// ── Generic pass-through ──────────────────────────────────────────────────────

describe('generic pass-through', () => {
  it('forwards repeated and scalar query params', async () => {
    stubAgent({ other: () => json([]) });
    const app = await buildApp();

    await app.inject({ method: 'GET', url: '/api/proxy/agent/threads/search?tag=a&tag=b&limit=5' });

    expect(calls[0].url).toBe(`${AGENT}/threads/search?tag=a&tag=b&limit=5`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers).not.toHaveProperty('Content-Type');
    expect(headers['X-User-ID']).toBeDefined();
    expect(calls[0].init.body).toBeUndefined();
    await app.close();
  });

  it('sends JSON content type and body for POST, but not for a body-less DELETE', async () => {
    stubAgent({ other: () => new Response(null, { status: 204 }) });
    const app = await buildApp();

    await app.inject({ method: 'POST', url: '/api/proxy/agent/threads', payload: { a: 1 } });
    const del = await app.inject({ method: 'DELETE', url: '/api/proxy/agent/threads/t1' });
    await app.inject({
      method: 'DELETE',
      url: '/api/proxy/agent/threads/t2',
      headers: { 'content-type': 'application/json' },
      payload: '{"cascade":true}',
    });
    await app.inject({
      method: 'PATCH',
      url: '/api/proxy/agent/threads/t3',
      headers: { 'content-type': 'application/json' },
      payload: '   ',
    });

    const [post, delNoBody, delBody, patchEmpty] = calls;
    expect((post.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(post.init.body).toBe('{"a":1}');
    expect(del.statusCode).toBe(204);
    expect(delNoBody.init.headers).not.toHaveProperty('Content-Type');
    expect(delNoBody.init.body).toBeUndefined();
    expect((delBody.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(delBody.init.body).toBe('{"cascade":true}');
    // Whitespace-only JSON body parses to undefined: content type kept (non-DELETE), no body sent.
    expect((patchEmpty.init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect(patchEmpty.init.body).toBeUndefined();
    await app.close();
  });

  it('serves thread state from cache until TTL expires, and bypasses it on no-cache', async () => {
    let n = 0;
    stubAgent({ state: () => json({ version: ++n }) });
    const app = await buildApp();
    const now = vi.spyOn(Date, 'now');
    const t0 = 1_700_000_000_000;
    now.mockReturnValue(t0);
    const get = (headers: Record<string, string> = {}) =>
      app.inject({ method: 'GET', url: '/api/proxy/agent/threads/cache-t/state', headers });

    const first = await get();
    const hit = await get();
    const bypass = await get({ 'cache-control': 'no-cache' });
    now.mockReturnValue(t0 + 3_001);
    const expired = await get();

    expect(first.headers['x-cache']).toBe('MISS');
    expect(first.json()).toEqual({ version: 1 });
    expect(hit.headers['x-cache']).toBe('HIT');
    expect(hit.json()).toEqual({ version: 1 });
    expect(bypass.headers['x-cache']).toBe('MISS');
    expect(bypass.json()).toEqual({ version: 2 });
    expect(expired.headers['x-cache']).toBe('MISS');
    expect(expired.json()).toEqual({ version: 3 });
    invalidateThreadStateCache('cache-t');
    await app.close();
  });

  it('does not cache failed thread state responses', async () => {
    stubAgent({ state: () => json({ error: 'nope' }, 500) });
    const app = await buildApp();

    const a = await app.inject({ method: 'GET', url: '/api/proxy/agent/threads/fail-t/state' });
    const b = await app.inject({ method: 'GET', url: '/api/proxy/agent/threads/fail-t/state' });

    expect(a.statusCode).toBe(500);
    expect(a.headers['x-cache']).toBeUndefined();
    expect(b.headers['x-cache']).toBeUndefined();
    expect(calls).toHaveLength(2);
    await app.close();
  });

  it('evicts the oldest cached thread state once 50 entries are stored', async () => {
    stubAgent({ state: (url) => json({ url }) });
    const app = await buildApp();
    const get = (id: string) => app.inject({ method: 'GET', url: `/api/proxy/agent/threads/${id}/state` });

    for (let i = 0; i < 51; i++) await get(`evict-${i}`);
    const fetchesBefore = calls.length;
    const oldest = await get('evict-0');
    const newest = await get('evict-50');

    expect(oldest.headers['x-cache']).toBe('MISS');
    expect(newest.headers['x-cache']).toBe('HIT');
    expect(calls.length).toBe(fetchesBefore + 1);
    for (let i = 0; i <= 50; i++) invalidateThreadStateCache(`evict-${i}`);
    await app.close();
  });

  it('a completed stream invalidates the cached thread state', async () => {
    let n = 0;
    stubAgent({ state: () => json({ v: ++n }), run: () => sseResponse('') });
    const app = await buildApp();
    const getState = () => app.inject({ method: 'GET', url: '/api/proxy/agent/threads/th-1/state' });

    await getState();
    expect((await getState()).headers['x-cache']).toBe('HIT');
    await stream(app);
    const after = await getState();

    expect(after.headers['x-cache']).toBe('MISS');
    invalidateThreadStateCache('th-1');
    await app.close();
  });
});

// ── Feedback & health ─────────────────────────────────────────────────────────

describe('feedback and health', () => {
  it('feedback forwards the bearer token and mirrors the agent status', async () => {
    session = { token: { access_token: 'fb', expires_at: Date.now() + 3_600_000 } };
    stubAgent({ other: () => json({ saved: true }, 201) });
    const app = await buildApp();

    const res = await app.inject({ method: 'POST', url: '/api/proxy/agent/feedback', payload: { score: 1 } });

    expect(res.statusCode).toBe(201);
    expect(calls[0].url).toBe(`${AGENT}/feedback`);
    expect((calls[0].init.headers as Record<string, string>).Authorization).toBe('Bearer fb');
    await app.close();
  });

  it('health reports "healthy" when the agent body is not JSON or has no status', async () => {
    stubAgent({ other: () => new Response('OK', { status: 200 }) });
    const app = await buildApp();

    const res = await app.inject({ method: 'GET', url: '/api/health/agent' });

    expect(res.json()).toMatchObject({ status: 'healthy', statusCode: 200 });
    await app.close();
  });
});
