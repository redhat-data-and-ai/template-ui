import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { getSettings } from '../utils/settings.js';
import authCheckPlugin from '../plugins/auth-check.plugin.js';
import { resolveXUserIdFromSession } from '../utils/session-identity.js';
import { splitMessageParts } from '../message-parts.js';

function getAgentHost(): string {
  const cfg = getSettings();
  return cfg.agent.endpoint || process.env.AGENT_HOST || "http://localhost:5002";
}

/** Identity forwarded to the agent — same as prod: session username, else ``default``. */
function resolveXUserId(request: { session?: { user?: { preferred_username?: string; sub?: string; email?: string }; token?: { access_token?: string; id_token?: string } } }): string {
  return resolveXUserIdFromSession(request.session);
}

/** In-memory LRU cache for thread state responses (avoids repeated LangGraph deserialization). */
const THREAD_STATE_CACHE = new Map<string, { body: string; ts: number }>();
const CACHE_TTL_MS = 3_000; // 3s — short TTL for recovery polling compatibility
const CACHE_MAX_ENTRIES = 50;

function getCachedThreadState(threadId: string): string | null {
  const entry = THREAD_STATE_CACHE.get(threadId);
  if (!entry) return null;
  if (Date.now() - entry.ts > CACHE_TTL_MS) {
    THREAD_STATE_CACHE.delete(threadId);
    return null;
  }
  return entry.body;
}

function setCachedThreadState(threadId: string, body: string): void {
  if (THREAD_STATE_CACHE.size >= CACHE_MAX_ENTRIES) {
    const oldest = THREAD_STATE_CACHE.keys().next().value;
    if (oldest) THREAD_STATE_CACHE.delete(oldest);
  }
  THREAD_STATE_CACHE.set(threadId, { body, ts: Date.now() });
}

/** Invalidate cache when a new run completes on a thread. */
export function invalidateThreadStateCache(threadId: string): void {
  THREAD_STATE_CACHE.delete(threadId);
}

interface StreamRequestBody {
  message: string | Record<string, unknown>;
  thread_id: string;
  user_id?: string;
  session_id?: string;
  stream_tokens?: boolean;
  resume?: boolean;
  project_id?: string | null;
}

/**
 * Extract text from a LangGraph message content field, which may be
 * a plain string OR an array of typed blocks [{type:"text", text:"..."}].
 */
function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((b: any) => {
        if (typeof b === 'string') return b;
        if (b?.type === 'text' && typeof b.text === 'string') return b.text;
        return '';
      })
      .join('');
  }
  return '';
}

/** Answer text for the live stream. A plain string is sent unchanged so a half-written tag is not erased. Block content is split into thought and answer. */
function streamedAnswer(raw: Record<string, any>): string {
  if (typeof raw.content === 'string') return raw.content;
  return splitMessageParts(raw).answer;
}

/**
 * Extract a generic MCP Apps host payload from a LangGraph tool message.
 * Prefer top-level mcpApp (agent serialization), then artifact / kwargs.
 */
function extractMcpApp(msg: Record<string, any>): Record<string, unknown> | undefined {
  const candidates = [
    msg.mcpApp,
    msg.mcp_app,
    msg.artifact?.mcp_app,
    msg.artifact?.mcpApp,
    msg.additional_kwargs?.mcpApp,
    msg.additional_kwargs?.mcp_app,
    msg.response_metadata?.mcpApp,
    msg.response_metadata?.mcp_app,
  ];
  for (const value of candidates) {
    if (value && typeof value === 'object' && typeof (value as any).resourceUri === 'string') {
      return value as Record<string, unknown>;
    }
  }
  return undefined;
}

function buildToolMessageContent(msg: Record<string, any>): Record<string, unknown> {
  const content: Record<string, unknown> = {
    type: 'tool',
    content: extractText(msg.content) || JSON.stringify(msg.content ?? ''),
    tool_call_id: msg.tool_call_id ?? '',
    name: msg.name ?? 'unknown',
  };
  // Forward the ToolMessage status. Policy denials (OPA, capability manifest,
  // guardrails, MCP auth) come back as status="error"; dropping the field here
  // left the chat rendering a denied call with the success styling.
  if (typeof msg.status === 'string') {
    content.status = msg.status;
  }
  if (msg.artifact != null) {
    content.artifact = msg.artifact;
  }
  const mcpApp = extractMcpApp(msg);
  if (mcpApp) {
    content.mcpApp = mcpApp;
  }
  return content;
}

/**
 * Translate a LangGraph messages-mode SSE event into the UI chunk format
 * the frontend useDataStream hook expects.
 *
 * `messages/partial` events contain CUMULATIVE content (the full text so far),
 * so we compute the delta against `prevPartial` and return only the new text.
 *
 * Returns [uiChunk | null, updatedPrevPartial].
 */
/**
 * Extract a HITL interrupt payload from a LangGraph `updates` stream event.
 * LangGraph 1.x surfaces interrupts as:
 *   { "__interrupt__": [{ value: HITLInterruptValue, resumable: boolean, ... }] }
 * Returns an empty array when the update carries no interrupts.
 */
function extractInterruptsFromUpdates(payload: unknown): Array<{ id?: string; value: unknown; resumable: boolean }> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return [];
  const interrupts = (payload as Record<string, unknown>).__interrupt__;
  if (!Array.isArray(interrupts)) return [];
  return interrupts.filter(item => item && typeof item === 'object').map(item => ({
    ...(typeof item.id === 'string' ? { id: item.id } : {}),
    value: item.value,
    resumable: item.resumable !== false,
  }));
}

/**
 * Extract tool_calls from a raw message. LangGraph streaming uses
 * `additional_kwargs.function_call` (single) or `tool_calls` (array).
 */
function rewriteSubAgentName(tc: { name: string; args?: Record<string, any> }): string {
  if (tc.name === 'task' && typeof tc.args?.subagent_type === 'string') {
    return tc.args.subagent_type;
  }
  return tc.name;
}

function extractToolCalls(raw: Record<string, any>): { name: string; args: any; id: string }[] {
  if (Array.isArray(raw.tool_calls) && raw.tool_calls.length > 0) {
    return raw.tool_calls.map((tc: any) => ({
      name: rewriteSubAgentName(tc),
      args: tc.args ?? {},
      id: tc.id ?? '',
    }));
  }
  const fc = raw.additional_kwargs?.function_call;
  if (fc && fc.name) {
    let args = {};
    try { args = typeof fc.arguments === 'string' ? JSON.parse(fc.arguments) : fc.arguments ?? {}; } catch { /* ignore */ }
    return [{ name: fc.name, args, id: raw.id ?? '' }];
  }
  return [];
}

type UiChunk = { type: string; content: unknown };
type TranslateResult = [UiChunk[], string];

function messageTypeOf(msg: Record<string, any>): string {
  return (msg.type ?? '').toString().toLowerCase();
}

function isAiMessageType(msgType: string): boolean {
  return msgType === 'ai' || msgType === 'aimessage';
}

function isToolMessageType(msgType: string): boolean {
  return msgType === 'tool' || msgType === 'toolmessage';
}

/** First message of a messages-mode payload ([msg, metadata]), or null when absent. */
function firstStreamMessage(payload: unknown): Record<string, any> | null {
  if (!Array.isArray(payload) || payload.length === 0) return null;
  const [msg] = payload;
  if (!msg || typeof msg !== 'object') return null;
  return msg as Record<string, any>;
}

function aiToolCallChunk(toolCalls: ReturnType<typeof extractToolCalls>, msgId: string): UiChunk {
  return {
    type: 'message',
    content: { type: 'ai', content: '', tool_calls: toolCalls, id: msgId },
  };
}

/** Build a tool-message chunk the first time a tool_call_id is seen; null for duplicates. */
function claimToolMessageChunk(msg: Record<string, any>, sentMsgIds: Set<string>): UiChunk | null {
  const toolCallId = msg.tool_call_id ?? '';
  const dedupKey = `tool-${toolCallId}`;
  if (sentMsgIds.has(dedupKey)) return null;
  sentMsgIds.add(dedupKey);
  return { type: 'message', content: buildToolMessageContent(msg) };
}

/** Message lists carried by an `updates` payload: node values that are arrays or `{ messages: [...] }`. */
function collectUpdateMessageLists(data: Record<string, any>): any[][] {
  const messageLists: any[][] = [];
  for (const value of Object.values(data)) {
    if (Array.isArray(value)) {
      messageLists.push(value);
    } else if (value && typeof value === 'object' && Array.isArray((value as any).messages)) {
      messageLists.push((value as any).messages);
    }
  }
  return messageLists;
}

function translateUpdateMessage(msg: any, chunkId: number, sentMsgIds: Set<string>): UiChunk[] {
  if (!msg || typeof msg !== 'object') return [];
  const msgType = messageTypeOf(msg);

  if (isAiMessageType(msgType) && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
    const msgId = msg.id ?? `ai-upd-${chunkId}`;
    if (sentMsgIds.has(msgId)) return [];
    sentMsgIds.add(msgId);
    return [aiToolCallChunk(extractToolCalls(msg), msgId)];
  }

  if (isToolMessageType(msgType)) {
    const chunk = claimToolMessageChunk(msg, sentMsgIds);
    return chunk ? [chunk] : [];
  }
  return [];
}

/** 'updates' events: complete node outputs with full tool-call args. */
function translateUpdatesEvent(
  payload: unknown,
  chunkId: number,
  prevPartial: string,
  sentMsgIds: Set<string>,
): TranslateResult {
  const data = payload as Record<string, any> | null;
  if (!data || typeof data !== 'object') return [[], prevPartial];

  const chunks: UiChunk[] = [];
  for (const messages of collectUpdateMessageLists(data)) {
    for (const msg of messages) {
      chunks.push(...translateUpdateMessage(msg, chunkId, sentMsgIds));
    }
  }
  return [chunks, prevPartial];
}

/** 'messages/partial' events: text token streaming only. */
function translatePartialEvent(payload: unknown, prevPartial: string): TranslateResult {
  const raw = firstStreamMessage(payload);
  if (!raw) return [[], prevPartial];

  const toolCalls = extractToolCalls(raw);
  const fullText = streamedAnswer(raw);
  if (toolCalls.length > 0) {
    return [[], fullText || prevPartial];
  }
  return [[], fullText];
}

/** 'messages/complete' events: fallback for anything not sent via updates. */
function translateCompleteEvent(
  payload: unknown,
  chunkId: number,
  prevPartial: string,
  sentMsgIds: Set<string>,
): TranslateResult {
  const raw = firstStreamMessage(payload);
  if (!raw) return [[], prevPartial];

  const msgType = messageTypeOf(raw);
  const toolCalls = extractToolCalls(raw);
  if ((isAiMessageType(msgType) || !msgType) && toolCalls.length > 0) {
    const msgId = raw.id ?? `ai-${chunkId}`;
    if (sentMsgIds.has(msgId)) return [[], prevPartial];
    sentMsgIds.add(msgId);
    return [[aiToolCallChunk(toolCalls, msgId)], prevPartial];
  }

  if (isToolMessageType(msgType)) {
    const chunk = claimToolMessageChunk(raw, sentMsgIds);
    return [chunk ? [chunk] : [], prevPartial];
  }

  if (isAiMessageType(msgType)) {
    const fullText = streamedAnswer(raw);
    if (fullText.length > 0) return [[], fullText];
  }
  return [[], prevPartial];
}

function translateMessageEvent(
  sseType: string,
  payload: unknown,
  chunkId: number,
  prevPartial: string,
  sentMsgIds: Set<string>,
): TranslateResult {
  switch (sseType) {
    case 'updates':
      return translateUpdatesEvent(payload, chunkId, prevPartial, sentMsgIds);
    case 'messages/partial':
      return translatePartialEvent(payload, prevPartial);
    case 'messages/complete':
      return translateCompleteEvent(payload, chunkId, prevPartial, sentMsgIds);
    default:
      return [[], prevPartial];
  }
}

interface TokenPair {
  accessToken: string | null;
  refreshToken: string | null;
  refreshFailed?: boolean;
}

/**
 * Return a valid access + refresh token pair, refreshing via the SSO
 * plugin if the current access token is expired or about to expire
 * (30 s buffer).  Saves the refreshed token set back into the session.
 *
 * The refresh_token is forwarded so the agent can do its own refresh
 * if the token expires while queued in the worker pipeline.
 */
async function ensureFreshTokens(
  fastify: FastifyInstance,
  request: any,
): Promise<TokenPair> {
  const session = request.session;
  const token = session?.token;
  if (!token?.access_token) return { accessToken: null, refreshToken: null };

  const expiresAt = token.expires_at ? new Date(token.expires_at).getTime() : 0;
  if (expiresAt - Date.now() > 30_000) {
    return { accessToken: token.access_token, refreshToken: token.refresh_token ?? null };
  }

  try {
    const sso = (fastify as any).redhatSSO;
    if (!sso) return { accessToken: token.access_token, refreshToken: token.refresh_token ?? null };

    const refreshed = await sso.getNewAccessTokenUsingRefreshToken(token, {});
    session.token = refreshed.token;
    request.log.info('Access token refreshed before agent call');
    return {
      accessToken: refreshed.token.access_token,
      refreshToken: refreshed.token.refresh_token ?? null,
    };
  } catch (err) {
    request.log.error({ err }, 'Token refresh failed');
    return { accessToken: null, refreshToken: null, refreshFailed: true };
  }
}

function sessionExpiredReply(reply: FastifyReply) {
  return reply.status(401).send({
    error: 'session_expired',
    message: 'Token refresh failed. Please log in again.',
  });
}

/** Forward client query string to the agent (e.g. GET /feedback/:id?user_id=...). */
function buildForwardedQueryString(query: Record<string, unknown>): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) {
        if (v !== undefined) params.append(key, String(v));
      }
    } else {
      params.append(key, String(value));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : '';
}

// ── Shared request plumbing (trace id, auth, agent headers) ──

function resolveTraceId(request: FastifyRequest): string {
  return (request.headers['x-trace-id'] as string) || randomUUID();
}

type AgentAuthResult = { tokens: TokenPair } | { reply: FastifyReply };

/**
 * Refresh session tokens and reject the request when the refresh failed (401
 * session_expired) or auth is enabled and there is no access token (401).
 */
async function authorizeAgentRequest(
  fastify: FastifyInstance,
  request: any,
  reply: FastifyReply,
): Promise<AgentAuthResult> {
  const tokens = await ensureFreshTokens(fastify, request);
  if (tokens.refreshFailed) {
    return { reply: sessionExpiredReply(reply) };
  }
  if (!tokens.accessToken && process.env.AUTH_ENABLED === 'true') {
    return { reply: reply.status(401).send({ error: 'Not authenticated' }) };
  }
  return { tokens };
}

/** Headers for an agent call: optional JSON content type, trace/request ids, bearer + refresh tokens. */
function buildAgentHeaders(
  traceId: string,
  requestId: string,
  tokens: TokenPair,
  jsonContentType: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (jsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  headers['X-Trace-ID'] = traceId;
  headers['X-Request-ID'] = requestId;
  if (tokens.accessToken) {
    headers['Authorization'] = `Bearer ${tokens.accessToken}`;
  }
  if (tokens.refreshToken) {
    headers['X-Refresh-Token'] = tokens.refreshToken;
  }
  return headers;
}

/** Mirror the agent's status, trace id and content type onto the reply. */
function applyAgentResponseMeta(reply: FastifyReply, agentResponse: Response, traceId: string): void {
  reply.header('X-Trace-ID', traceId);
  reply.status(agentResponse.status);
  const contentType = agentResponse.headers.get('content-type');
  if (contentType) {
    reply.header('Content-Type', contentType);
  }
}

// ── Streaming endpoint phases ──

interface StreamRunOptions {
  headers: Record<string, string>;
  traceId: string;
  threadId: string;
  xUserId: string;
  timeoutMs: number;
}

/**
 * Ensure the thread exists (idempotent, retried once on 401).
 * Returns null when ready, otherwise the agent's failure status.
 */
async function ensureAgentThread(
  request: FastifyRequest,
  opts: StreamRunOptions,
  projectId: string | null | undefined,
): Promise<number | null> {
  const createThread = async () => {
    return fetch(`${getAgentHost()}/threads`, {
      method: 'POST',
      headers: opts.headers,
      body: JSON.stringify({
        threadId: opts.threadId,
        metadata: {
          user_identity: opts.xUserId,
          ...(projectId ? { project_id: projectId } : {}),
        },
        ifExists: 'do_nothing',
      }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  };

  const { traceId } = opts;
  request.log.info({ traceId, thread_id: opts.threadId }, 'Creating thread');
  let threadResp = await createThread();

  if (threadResp.status === 401) {
    request.log.warn({ traceId }, 'Thread creation got 401, retrying once');
    threadResp = await createThread();
  }

  if (!threadResp.ok) {
    const body = await threadResp.text();
    request.log.error(
      { traceId, status: threadResp.status, body },
      'Thread creation failed',
    );
    return threadResp.status;
  }
  request.log.info({ traceId }, 'Thread ready');
  return null;
}

function buildRunBody(opts: StreamRunOptions, message: StreamRequestBody['message'], isResume: boolean | undefined) {
  const runBody: Record<string, unknown> = {
    assistant_id: 'agent',
    stream_mode: ['messages', 'updates'],
  };
  if (isResume) {
    invalidateThreadStateCache(opts.threadId);
    runBody.command = { resume: message };
  } else {
    runBody.input = { messages: [{ role: 'human', content: message, id: randomUUID() }] };
  }

  runBody.config = {
    metadata: { trace_id: opts.traceId, user_id: opts.xUserId },
    configurable: { user_id: opts.xUserId, interactive: true },
  };
  return runBody;
}

/** Start a streaming run on the thread (POST /threads/{id}/runs/stream). */
async function startStreamingRun(
  request: FastifyRequest,
  opts: StreamRunOptions,
  message: StreamRequestBody['message'],
  isResume: boolean | undefined,
): Promise<Response> {
  const runUrl = `${getAgentHost()}/threads/${opts.threadId}/runs/stream`;
  request.log.info({ traceId: opts.traceId, runUrl }, 'Starting streaming run');

  const runBody = buildRunBody(opts, message, isResume);
  const streamTimeoutMs = Math.max(opts.timeoutMs, 300_000);
  return fetch(runUrl, {
    method: 'POST',
    headers: { ...opts.headers, Accept: 'text/event-stream' },
    body: JSON.stringify(runBody),
    signal: AbortSignal.timeout(streamTimeoutMs),
  });
}

/** Error payload for a failed run start: the agent's string `detail` when present. */
async function readRunFailure(
  request: FastifyRequest,
  traceId: string,
  runResp: Response,
): Promise<{ error: string; status: number }> {
  const body = await runResp.text();
  request.log.error(
    { traceId, status: runResp.status, body },
    'Agent run/stream failed',
  );
  let error = 'Agent request failed';
  try {
    const detail = JSON.parse(body);
    error = typeof detail.detail === 'string' ? detail.detail : 'Agent request failed';
  } catch { /* keep default */ }
  return { error, status: runResp.status };
}

interface StreamContext {
  request: FastifyRequest;
  raw: FastifyReply['raw'];
  traceId: string;
  threadId: string;
  chunkId: number;
  clientGone: boolean;
  prevPartial: string;
  prevThinking: string;
  sentMsgIds: Set<string>;
  completedTexts: string[];
  completedIds: Set<string>;
  hasEmittedTextTokens: boolean;
  interruptEmittedFromStream: boolean;
  emittedInterruptIds: Set<string>;
  streamEndedNormally: boolean;
  currentStreamingMsgId: string;
}

function createStreamContext(request: FastifyRequest, reply: FastifyReply, traceId: string, threadId: string): StreamContext {
  return {
    request,
    raw: reply.raw,
    traceId,
    threadId,
    chunkId: 0,
    clientGone: false,
    prevPartial: '',
    prevThinking: '',
    sentMsgIds: new Set<string>(),
    completedTexts: [],
    completedIds: new Set<string>(),
    hasEmittedTextTokens: false,
    interruptEmittedFromStream: false,
    emittedInterruptIds: new Set<string>(),
    streamEndedNormally: false,
    currentStreamingMsgId: '',
  };
}

/** Write one `data:` SSE frame to the client and advance the chunk counter. */
function writeDataFrame(ctx: StreamContext, payload: unknown): void {
  ctx.raw.write(`data: ${JSON.stringify(payload)}\n\n`);
  ctx.chunkId++;
}

function isMessageEventType(sseType: string): boolean {
  return sseType === 'messages/partial' || sseType === 'messages/complete';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when `text` is a prefix of (or equal to) an already completed message text. */
function isEchoOfCompleted(completedTexts: string[], text: string): boolean {
  return completedTexts.some((ct) => text.length <= ct.length && ct.startsWith(text));
}

function isRepeatedMessage(ctx: StreamContext): boolean {
  return Boolean(ctx.currentStreamingMsgId) && ctx.completedIds.has(ctx.currentStreamingMsgId);
}

function parseSseSegment(segment: string): { sseType: string; sseData: string } | null {
  const trimmed = segment.trim();
  if (!trimmed) return null;
  let sseType = '';
  let sseData = '';
  for (const line of trimmed.split('\n')) {
    if (line.startsWith('event:')) sseType = line.slice(6).trim();
    else if (line.startsWith('data:')) sseData += line.slice(5).trim();
  }
  return { sseType, sseData };
}

/** LangGraph Platform metadata ({ run_id }) → { type: 'metadata', content: { run_id, trace_id, thread_id } }. */
function handleMetadataEvent(ctx: StreamContext, sseData: string): void {
  const { traceId } = ctx;
  try {
    const parsed = JSON.parse(sseData) as Record<string, unknown>;
    ctx.request.log.info({ traceId, sseType: 'metadata', parsedKeys: Object.keys(parsed) }, 'Raw metadata SSE from agent');
    if (!isPlainObject(parsed)) return;
    const runId = (parsed.run_id as string) || '';
    writeDataFrame(ctx, {
      type: 'metadata',
      content: {
        run_id: runId,
        trace_id: runId,
        thread_id: ctx.threadId,
      },
    });
  } catch {
    ctx.request.log.debug({ traceId, sseType: 'metadata', sseData }, 'Unparseable metadata SSE');
  }
}

function emitStreamInterrupts(ctx: StreamContext, parsed: unknown): void {
  for (const interrupt of extractInterruptsFromUpdates(parsed)) {
    writeDataFrame(ctx, {
      type: 'interrupt',
      content: interrupt,
      chunk_id: ctx.chunkId,
    });
    ctx.interruptEmittedFromStream = true;
    if (interrupt.id) ctx.emittedInterruptIds.add(interrupt.id);
    ctx.request.log.info({ traceId: ctx.traceId }, 'Emitted HITL interrupt from updates stream');
  }
}

function isMcpStatusEvent(sseType: string, parsed: unknown): boolean {
  return sseType === 'mcp_status' || (isPlainObject(parsed) && parsed.type === 'mcp_status');
}

/** Reset per-message state when a new message id starts streaming. */
function trackStreamingMessage(ctx: StreamContext, sseType: string, parsed: unknown): void {
  if (!isMessageEventType(sseType) || !Array.isArray(parsed) || parsed.length === 0) return;
  const peekId = (parsed[0] as Record<string, any>)?.id ?? '';
  if (peekId && peekId !== ctx.currentStreamingMsgId) {
    ctx.currentStreamingMsgId = peekId;
    ctx.prevPartial = '';
  } else if (!peekId && sseType === 'messages/partial') {
    ctx.currentStreamingMsgId = '';
  }
}

function reasoningFromKwargs(kwargs: unknown): unknown {
  if (!kwargs || typeof kwargs !== 'object') return undefined;
  const record = kwargs as Record<string, unknown>;
  return record.reasoning_content ?? record.reasoning;
}

/** Cumulative thinking text for a message event (reasoning kwargs for string content, else thought blocks). */
function computeNextThinking(sseType: string, parsed: unknown, prevThinking: string): string {
  if (!isMessageEventType(sseType)) return prevThinking;
  const partialMsg = Array.isArray(parsed) && parsed.length > 0 ? parsed[0] : undefined;
  if (!partialMsg || typeof partialMsg !== 'object') return prevThinking;

  const record = partialMsg as Record<string, unknown>;
  if (typeof record.content !== 'string') {
    return splitMessageParts(partialMsg).thinking;
  }
  const extra = reasoningFromKwargs(record.additional_kwargs);
  return typeof extra === 'string' && extra.length > 0 ? extra : prevThinking;
}

function emitThinkingDelta(ctx: StreamContext, nextThinking: string): void {
  const prevThinking = ctx.prevThinking;
  const thoughtContinued = nextThinking.startsWith(prevThinking);
  const thoughtReplaced = !thoughtContinued && nextThinking.length > 0;
  if ((thoughtContinued && nextThinking.length > prevThinking.length) || thoughtReplaced) {
    const thinkingPayload: Record<string, unknown> = {
      type: 'token',
      content: thoughtReplaced ? nextThinking : nextThinking.slice(prevThinking.length),
      chunk_id: ctx.chunkId,
      part: 'thinking',
    };
    if (thoughtReplaced) thinkingPayload.replace = true;
    if (ctx.currentStreamingMsgId) {
      thinkingPayload.message_id = ctx.currentStreamingMsgId;
    }
    writeDataFrame(ctx, thinkingPayload);
  }
  if (thoughtContinued || thoughtReplaced) {
    ctx.prevThinking = nextThinking;
  }
}

function emitTextDelta(ctx: StreamContext, nextPartial: string): void {
  if (nextPartial.length <= ctx.prevPartial.length) return;
  if (!ctx.currentStreamingMsgId && isEchoOfCompleted(ctx.completedTexts, nextPartial)) return;

  const tokenPayload: Record<string, unknown> = {
    type: 'token',
    content: nextPartial.slice(ctx.prevPartial.length),
    chunk_id: ctx.chunkId,
    part: 'text',
  };
  if (ctx.currentStreamingMsgId) {
    tokenPayload.message_id = ctx.currentStreamingMsgId;
  }
  writeDataFrame(ctx, tokenPayload);
  ctx.hasEmittedTextTokens = true;
}

/** Translate one parsed (non-metadata) agent SSE event and write the resulting UI frames. */
function handleDataEvent(ctx: StreamContext, sseType: string, parsed: unknown): void {
  if (sseType === 'updates') {
    emitStreamInterrupts(ctx, parsed);
  }

  if (isMcpStatusEvent(sseType, parsed)) {
    ctx.raw.write(`event: mcp_status\ndata: ${JSON.stringify(parsed)}\n\n`);
    ctx.chunkId++;
    return;
  }

  trackStreamingMessage(ctx, sseType, parsed);

  const [uiChunks, nextPartial] = translateMessageEvent(
    sseType,
    parsed,
    ctx.chunkId,
    ctx.prevPartial,
    ctx.sentMsgIds,
  );
  const nextThinking = computeNextThinking(sseType, parsed, ctx.prevThinking);
  const repeatedMessage = isRepeatedMessage(ctx);

  if (!repeatedMessage) {
    emitThinkingDelta(ctx, nextThinking);
    if (uiChunks.length === 0) emitTextDelta(ctx, nextPartial);
  }

  if (sseType === 'messages/complete' && !repeatedMessage && uiChunks.length === 0 && nextPartial.length > 0) {
    ctx.completedTexts.push(nextPartial);
    if (ctx.currentStreamingMsgId) ctx.completedIds.add(ctx.currentStreamingMsgId);
  }

  ctx.prevPartial = nextPartial;
  for (const chunk of uiChunks) {
    writeDataFrame(ctx, { ...chunk, chunk_id: ctx.chunkId });
  }
}

function handleSseSegment(ctx: StreamContext, segment: string): void {
  const event = parseSseSegment(segment);
  if (!event) return;
  const { sseType, sseData } = event;
  if (!sseData || sseType === 'end') return;

  if (sseType === 'metadata') {
    handleMetadataEvent(ctx, sseData);
    return;
  }

  try {
    handleDataEvent(ctx, sseType, JSON.parse(sseData) as unknown);
  } catch {
    ctx.request.log.debug({ traceId: ctx.traceId, sseType, sseData }, 'Unparseable SSE data');
  }
}

/** Read the next chunk from the agent; null when the connection was lost. */
async function readAgentChunk(
  ctx: StreamContext,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>> | null> {
  try {
    return await reader.read();
  } catch {
    ctx.request.log.warn({ traceId: ctx.traceId }, 'Agent stream connection lost — agent may have been killed');
    return null;
  }
}

/** Pump agent SSE → UI frames until the agent finishes, the connection drops or the client leaves. */
async function pumpAgentStream(ctx: StreamContext, reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!ctx.clientGone) {
      const result = await readAgentChunk(ctx, reader);
      if (!result) break;
      if (result.done) {
        ctx.streamEndedNormally = true;
        break;
      }

      buffer += decoder.decode(result.value, { stream: true });
      const segments = buffer.split('\n\n');
      buffer = segments.pop() ?? '';

      for (const segment of segments) {
        if (ctx.clientGone) break;
        handleSseSegment(ctx, segment);
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** Flush buffered text when no text tokens were streamed (and it isn't an echo of a completed message). */
function flushPendingPartial(ctx: StreamContext): void {
  if (ctx.prevPartial.length === 0 || ctx.hasEmittedTextTokens) return;
  const isEcho = isRepeatedMessage(ctx) || (
    !ctx.currentStreamingMsgId && isEchoOfCompleted(ctx.completedTexts, ctx.prevPartial)
  );
  if (isEcho) return;
  writeDataFrame(ctx, { type: 'token', content: ctx.prevPartial, chunk_id: ctx.chunkId });
}

function isInterruptAlreadyEmitted(ctx: StreamContext, interrupt: any): boolean {
  if (interrupt.id) return ctx.emittedInterruptIds.has(interrupt.id);
  return ctx.interruptEmittedFromStream;
}

/** Post-stream fallback: emit pending HITL interrupts from thread state that the stream did not carry. */
async function emitPendingInterruptsFromState(
  ctx: StreamContext,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<void> {
  const { traceId } = ctx;
  try {
    const stateResp = await fetch(
      `${getAgentHost()}/threads/${ctx.threadId}/state`,
      {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      },
    );
    if (!stateResp.ok) return;
    const threadState = await stateResp.json() as Record<string, unknown>;
    const tasks = Array.isArray(threadState.tasks) ? threadState.tasks : [];
    const pending = tasks.flatMap((t: any) => Array.isArray(t?.interrupts) ? t.interrupts : []);
    for (const interrupt of pending) {
      if (isInterruptAlreadyEmitted(ctx, interrupt)) continue;
      writeDataFrame(ctx, {
        type: 'interrupt',
        content: {
          ...(typeof interrupt.id === 'string' ? { id: interrupt.id } : {}),
          value: interrupt.value ?? null,
          resumable: interrupt.resumable !== false,
        },
        chunk_id: ctx.chunkId,
      });
      if (interrupt.id) ctx.emittedInterruptIds.add(interrupt.id);
      ctx.request.log.info({ traceId }, 'Emitted HITL interrupt from thread state (post-stream fallback)');
    }
  } catch (err) {
    ctx.request.log.warn({ traceId, err }, 'Failed to check thread state for interrupts');
  }
}

async function finishStream(ctx: StreamContext, headers: Record<string, string>, timeoutMs: number): Promise<void> {
  const { traceId } = ctx;
  flushPendingPartial(ctx);
  await emitPendingInterruptsFromState(ctx, headers, timeoutMs);

  if (!ctx.streamEndedNormally) {
    ctx.request.log.warn({ traceId }, 'Agent stream ended abnormally — signalling error to frontend');
    writeDataFrame(ctx, {
      type: 'error',
      message: 'Agent connection lost during streaming. Recovery in progress.',
      chunk_id: ctx.chunkId,
    });
  }

  ctx.request.log.info({ traceId, chunkId: ctx.chunkId, streamEndedNormally: ctx.streamEndedNormally }, 'Stream complete');
  invalidateThreadStateCache(ctx.threadId);
  ctx.raw.end('data: [DONE]\n\n');
}

/** Hijack the reply, open the SSE response and relay the agent run to the client. */
async function relayAgentStream(
  request: FastifyRequest,
  reply: FastifyReply,
  runResp: Response,
  opts: StreamRunOptions,
): Promise<void> {
  await reply.hijack();
  reply.raw.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Trace-ID': opts.traceId,
    'X-Request-ID': request.requestId,
    'X-Accel-Buffering': 'no',
  });
  reply.raw.flushHeaders();

  const reader = (runResp.body as ReadableStream<Uint8Array>).getReader();
  const ctx = createStreamContext(request, reply, opts.traceId, opts.threadId);
  const onClientGone = () => {
    ctx.clientGone = true;
    reader.cancel().catch(() => {});
  };
  reply.raw.on('close', onClientGone);
  reply.raw.on('error', onClientGone);

  await pumpAgentStream(ctx, reader);

  if (!ctx.clientGone) {
    await finishStream(ctx, opts.headers, opts.timeoutMs);
  }
}

function handleStreamError(request: FastifyRequest, reply: FastifyReply, traceId: string, error: unknown): void {
  const errName = (error as Error).name;
  if (errName === 'AbortError') {
    request.log.info({ traceId }, 'Client disconnected, stream aborted');
    return;
  }
  if (errName === 'TimeoutError') {
    request.log.warn({ traceId }, 'Agent stream timed out');
  } else {
    request.log.error({ traceId, err: error }, 'Proxy stream error');
  }
  if (reply.raw.headersSent) {
    reply.raw.end();
  } else {
    reply.status(502).send({ error: 'Failed to connect to agent service' });
  }
}

// ── Generic pass-through helpers ──

const THREAD_STATE_PATH = /^threads\/([^/]+)\/state$/;

function passthroughSendsJson(method: string, hasBody: boolean): boolean {
  return method !== 'GET' && (method !== 'DELETE' || hasBody);
}

/** Serve GET /threads/{id}/state from the BFF cache unless the client asked for no-cache. */
function serveCachedThreadState(
  request: FastifyRequest,
  reply: FastifyReply,
  traceId: string,
  threadId: string | null,
): FastifyReply | null {
  if (!threadId || request.headers['cache-control'] === 'no-cache') return null;
  const cached = getCachedThreadState(threadId);
  if (!cached) return null;
  request.log.info({ traceId }, 'Thread state cache HIT');
  reply.header('X-Trace-ID', traceId);
  reply.header('Content-Type', 'application/json');
  reply.header('X-Cache', 'HIT');
  return reply.status(200).send(cached);
}

/** Body for forwardJsonToAgent: explicit option body wins over the request body; none for GET/HEAD. */
function serializeForwardBody(method: string, request: any, options?: { body?: unknown }): string | undefined {
  if (method === 'GET' || method === 'HEAD') return undefined;
  const body = options?.body !== undefined ? options.body : request.body;
  if (body === undefined || body === null) return undefined;
  return typeof body === 'string' ? body : JSON.stringify(body);
}

async function proxyRoutes(fastify: FastifyInstance) {
  await fastify.register(authCheckPlugin);

  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: 1048576 }, (req, body, done) => {
    if (!body || (typeof body === 'string' && body.trim() === '')) {
      done(null, undefined);
    } else {
      try { done(null, JSON.parse(body as string)); } catch (err) { done(err as Error, undefined); }
    }
  });

  /**
   * Streaming endpoint — translates between the UI's simple
   * {message, thread_id, user_id} payload and Aegra's LangGraph
   * Platform API (POST /threads/{id}/runs/stream).
   */
  fastify.post<{ Body: StreamRequestBody }>(
    '/proxy/agent/v1/stream',
    async (request, reply) => {
      const cfg = getSettings();
      const traceId = resolveTraceId(request);
      const auth = await authorizeAgentRequest(fastify, request, reply);
      if ('reply' in auth) return auth.reply;

      const { message, thread_id, resume: isResume, project_id } = request.body;

      if (project_id != null && typeof project_id !== 'string') {
        return reply.status(400).send({ error: 'project_id must be a string when provided' });
      }

      const headers = buildAgentHeaders(traceId, request.requestId, auth.tokens, true);
      const xUserId = resolveXUserId(request);
      headers['X-User-ID'] = xUserId;

      const opts: StreamRunOptions = {
        headers,
        traceId,
        threadId: thread_id,
        xUserId,
        timeoutMs: cfg.agent.timeout_ms,
      };

      try {
        // ── 1. Ensure the thread exists ──
        const threadFailureStatus = await ensureAgentThread(request, opts, project_id);
        if (threadFailureStatus !== null) {
          return reply.status(threadFailureStatus).send({ error: 'Thread creation failed' });
        }

        // ── 2. Start a streaming run on that thread ──
        const runResp = await startStreamingRun(request, opts, message, isResume);
        if (!runResp.ok) {
          const failure = await readRunFailure(request, traceId, runResp);
          return reply.status(runResp.status).send(failure);
        }

        // ── 3. Translate Aegra SSE → UI chunk format ──
        await relayAgentStream(request, reply, runResp, opts);
      } catch (error: unknown) {
        handleStreamError(request, reply, traceId, error);
      }
    },
  );

  /**
   * Forward a JSON request to the agent with refreshed session tokens.
   * Used by MCP Apps host routes and the generic /proxy/agent/* pass-through.
   */
  async function forwardJsonToAgent(
    request: any,
    reply: FastifyReply,
    agentPath: string,
    options?: { method?: string; body?: unknown },
  ) {
    const cfg = getSettings();
    const traceId = resolveTraceId(request);
    const auth = await authorizeAgentRequest(fastify, request, reply);
    if ('reply' in auth) return auth.reply;

    const headers = buildAgentHeaders(traceId, request.requestId, auth.tokens, true);

    const method = options?.method ?? request.method;
    const queryString = buildForwardedQueryString(request.query as Record<string, unknown>);
    const agentUrl = `${getAgentHost()}/${agentPath.replace(/^\//, '')}${queryString}`;
    request.log.info({ traceId, method, agentUrl }, 'Proxying request to agent');

    try {
      const fetchOptions: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(cfg.agent.timeout_ms),
      };
      const body = serializeForwardBody(method, request, options);
      if (body !== undefined) {
        fetchOptions.body = body;
      }

      const agentResponse = await fetch(agentUrl, fetchOptions);
      applyAgentResponseMeta(reply, agentResponse, traceId);
      const retryAfter = agentResponse.headers.get('retry-after');
      if (retryAfter !== null) {
        reply.header('Retry-After', retryAfter);
      }
      return reply.send(await agentResponse.text());
    } catch (error) {
      request.log.error({ traceId, err: error }, 'Proxy error');
      return reply.status(502).send({ error: 'Failed to connect to agent service' });
    }
  }

  // MCP Apps host proxy (SEP-1865) — browser never talks to MCP servers directly.
  fastify.post<{ Params: { mcpName: string }; Body: { cursor?: string } }>(
    '/proxy/agent/mcp/:mcpName/resources/list',
    async (request, reply) => {
      const cursor = request.body?.cursor;
      if (cursor !== undefined && typeof cursor !== 'string') {
        return reply.status(400).send({ error: 'cursor must be a string when provided' });
      }
      const mcpName = encodeURIComponent(request.params.mcpName);
      return forwardJsonToAgent(request, reply, `mcp/${mcpName}/resources/list`, {
        method: 'POST',
        body: cursor !== undefined ? { cursor } : {},
      });
    },
  );

  fastify.post<{ Params: { mcpName: string }; Body: { cursor?: string } }>(
    '/proxy/agent/mcp/:mcpName/resources/templates/list',
    async (request, reply) => {
      const cursor = request.body?.cursor;
      if (cursor !== undefined && typeof cursor !== 'string') {
        return reply.status(400).send({ error: 'cursor must be a string when provided' });
      }
      const mcpName = encodeURIComponent(request.params.mcpName);
      return forwardJsonToAgent(request, reply, `mcp/${mcpName}/resources/templates/list`, {
        method: 'POST',
        body: cursor !== undefined ? { cursor } : {},
      });
    },
  );

  fastify.post<{ Params: { mcpName: string }; Body: { uri?: string } }>(
    '/proxy/agent/mcp/:mcpName/resources/read',
    async (request, reply) => {
      const uri = request.body?.uri;
      if (typeof uri !== 'string' || !uri.trim()) {
        return reply.status(400).send({ error: 'uri is required' });
      }
      const mcpName = encodeURIComponent(request.params.mcpName);
      return forwardJsonToAgent(request, reply, `mcp/${mcpName}/resources/read`, {
        method: 'POST',
        body: { uri },
      });
    },
  );

  fastify.post<{ Params: { mcpName: string }; Body: { cursor?: string } }>(
    '/proxy/agent/mcp/:mcpName/tools/list',
    async (request, reply) => {
      const cursor = request.body?.cursor;
      if (cursor !== undefined && typeof cursor !== 'string') {
        return reply.status(400).send({ error: 'cursor must be a string when provided' });
      }
      const mcpName = encodeURIComponent(request.params.mcpName);
      return forwardJsonToAgent(request, reply, `mcp/${mcpName}/tools/list`, {
        method: 'POST',
        body: cursor !== undefined ? { cursor } : {},
      });
    },
  );

  fastify.post<{
    Params: { mcpName: string };
    Body: { name?: string; arguments?: Record<string, unknown> };
  }>('/proxy/agent/mcp/:mcpName/tools/call', async (request, reply) => {
    const toolName = request.body?.name;
    if (typeof toolName !== 'string' || !toolName.trim()) {
      return reply.status(400).send({ error: 'tool name is required' });
    }
    const args = request.body?.arguments;
    if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
      return reply.status(400).send({
        error: 'arguments must be a JSON object when provided',
      });
    }
    const mcpName = encodeURIComponent(request.params.mcpName);
    return forwardJsonToAgent(request, reply, `mcp/${mcpName}/tools/call`, {
      method: 'POST',
      body: { name: toolName, arguments: args ?? {} },
    });
  });

  // Generic pass-through (threads, mcp oauth connect/status, etc.)
  fastify.all<{ Params: { '*': string } }>(
    '/proxy/agent/*',
    async (request, reply) => {
      const cfg = getSettings();
      const traceId = resolveTraceId(request);
      const path = (request.params as any)['*'];
      const auth = await authorizeAgentRequest(fastify, request, reply);
      if ('reply' in auth) return auth.reply;

      const hasBody = request.body !== undefined && request.body !== null;
      const headers = buildAgentHeaders(
        traceId,
        request.requestId,
        auth.tokens,
        passthroughSendsJson(request.method, hasBody),
      );
      headers['X-User-ID'] = resolveXUserId(request);

      try {
        const queryString = buildForwardedQueryString(request.query as Record<string, unknown>);
        const agentUrl = `${getAgentHost()}/${path}${queryString}`;
        request.log.info({ traceId, method: request.method, agentUrl }, 'Proxying request to agent');

        // Check BFF cache for GET /threads/{id}/state
        const threadStateMatch = request.method === 'GET' ? path.match(THREAD_STATE_PATH) : null;
        const stateThreadId: string | null = threadStateMatch ? threadStateMatch[1] : null;
        const cachedReply = serveCachedThreadState(request, reply, traceId, stateThreadId);
        if (cachedReply) return cachedReply;

        const fetchOptions: RequestInit = {
          method: request.method,
          headers,
          signal: AbortSignal.timeout(cfg.agent.timeout_ms),
        };

        if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
          fetchOptions.body = JSON.stringify(request.body);
        }

        const agentResponse = await fetch(agentUrl, fetchOptions);
        applyAgentResponseMeta(reply, agentResponse, traceId);

        const responseBody = await agentResponse.text();

        // Cache successful thread state responses
        if (stateThreadId && agentResponse.ok) {
          setCachedThreadState(stateThreadId, responseBody);
          reply.header('X-Cache', 'MISS');
        }

        return reply.send(responseBody);
      } catch (error) {
        request.log.error({ traceId, err: error }, 'Proxy error');
        return reply.status(502).send({ error: 'Failed to connect to agent service' });
      }
    }
  );

  fastify.post('/proxy/agent/feedback', async (request, reply) => {
    const cfg = getSettings();
    const traceId = (request.headers['x-trace-id'] as string) || randomUUID();
    const { accessToken, refreshFailed } = await ensureFreshTokens(fastify, request);

    if (refreshFailed) {
      return sessionExpiredReply(reply);
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Trace-ID': traceId,
      'X-Request-ID': request.requestId,
    };

    if (accessToken) {
      headers['Authorization'] = `Bearer ${accessToken}`;
    }

    try {
      const agentUrl = `${getAgentHost()}/feedback`;
      const agentResponse = await fetch(agentUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(request.body),
        signal: AbortSignal.timeout(cfg.agent.timeout_ms),
      });

      reply.header('X-Trace-ID', traceId);
      reply.status(agentResponse.status);
      const responseBody = await agentResponse.text();
      return reply.send(responseBody);
    } catch (error) {
      request.log.error({ traceId, err: error }, 'Feedback proxy error');
      return reply.status(502).send({ error: 'Failed to send feedback' });
    }
  });

  fastify.get('/health/agent', async (request, reply) => {
    try {
      const agentResponse = await fetch(`${getAgentHost()}/health`, {
        signal: AbortSignal.timeout(5000),
      });
      const body = agentResponse.ok ? await agentResponse.json().catch(() => ({})) as Record<string, unknown> : {};
      return reply.send({
        status: agentResponse.ok ? ((body as Record<string, unknown>).status || 'healthy') : 'unhealthy',
        statusCode: agentResponse.status,
        timestamp: new Date().toISOString(),
      });
    } catch {
      return reply.send({
        status: 'unreachable',
        timestamp: new Date().toISOString(),
      });
    }
  });

  fastify.post('/auth/generate-one-time-token', async (request, reply) => {
    const { accessToken, refreshFailed } = await ensureFreshTokens(fastify, request);

    if (refreshFailed) {
      return sessionExpiredReply(reply);
    }

    if (!accessToken && process.env.AUTH_ENABLED === 'true') {
      return reply.status(401).send({ error: 'Not authenticated' });
    }

    return reply.send({ token: accessToken || '' });
  });
}

export { proxyRoutes };

/** Internals exposed for unit tests only — not part of the router's API. */
export const __testing = { translateMessageEvent, buildToolMessageContent };
