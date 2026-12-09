import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AIMessage, Message } from '@langchain/langgraph-sdk';

import type { StreamEvent } from '@/hooks/useDataStream';
import {
  type StreamingManager,
  type InterruptPayload,
  type StreamCallback,
  type StreamRequest,
  type StreamStatus,
} from '@/lib/streaming/StreamingManager';
import { getStreamingManager } from '@/lib/streaming/streamingManagerRegistry';
import { useAppDispatch, useAppSelector } from '@/redux/hooks';
import type { AppDispatch } from '@/redux/store';
import {
  appendMessageToChat,
  removeLastMessageFromChat,
  mergeToolResult,
  resolveAllPendingToolCalls,
  selectChatById,
  selectStreamingState,
  updateChat,
  updateLastMessageInChat,
  updateStreamingState,
  type StreamingState,
} from '@/redux/slices/chats';
import { chatStorage } from '@/services/chatStorage';
import { getThreadState, getThreadStateAndInterrupt } from '@/services/agent-rest';
import { buildAppPath } from '@/lib/app-paths';
import { addToast } from '@/redux/slices/toasts';
import { assignThreadToProjectThunk } from '@/redux/slices/projects';
import { isClientCreatedChat } from '@/services/newChatTracker';
import { selectAlwaysAllowedTools } from '@/redux/slices/userSettings';
import { isSubAgentToolCall, extractSubAgentName } from '@/types/deep-agent';
import type { HITLInterruptValue, InterruptInfo } from '@/types/deep-agent';
import { mergeMessageWithMcpModelContext } from '@/types/mcp-apps';
import { randomIdSuffix } from '@/lib/random-id';

type TokenPart = 'thinking' | 'text';

function dispatchStreamToken(
  dispatch: AppDispatch,
  threadId: string,
  content: string,
  messageId: string | undefined,
  part: TokenPart | undefined,
  isStreamingTokensRef: { current: boolean },
  replace?: boolean,
): void {
  const isThinking = part === 'thinking';
  dispatch(updateStreamingState({ chatId: threadId, state: { isThinking } }));
  if (!isStreamingTokensRef.current) {
    const message = {
      type: 'ai',
      content: isThinking ? '' : content,
      tool_calls: [],
      id: messageId || `${Date.now()}-${randomIdSuffix()}`,
      ...(isThinking ? { thinking: content } : {}),
    } as AIMessage;
    dispatch(appendMessageToChat({ chatId: threadId, message }));
    isStreamingTokensRef.current = true;
    return;
  }
  dispatch(updateLastMessageInChat({
    chatId: threadId,
    content,
    part: isThinking ? 'thinking' : 'text',
    replace: isThinking ? replace : undefined,
  }));
}

function enrichInterrupt(interrupt: InterruptPayload): InterruptInfo {
  const raw = interrupt.value as string | HITLInterruptValue;
  if (typeof raw === 'object' && raw !== null && (raw as { type?: string }).type === 'mcp_auth_required') {
    return { ...interrupt, value: raw, payload: raw as unknown as NonNullable<InterruptInfo['payload']> };
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed
        && typeof parsed === 'object'
        && (parsed as { type?: string }).type === 'mcp_auth_required'
      ) {
        return { ...interrupt, value: raw, payload: parsed as NonNullable<InterruptInfo['payload']> };
      }
    } catch {
      // plain-text interrupt
    }
  }
  return { ...interrupt, value: raw };
}

function cloneMessages(messages: Message[]): Message[] {
  return messages.map((m) => JSON.parse(JSON.stringify(m)) as Message);
}

function serializeLastMessage(messages: Message[]): string {
  const last = messages[messages.length - 1];
  if (!last) {
    return '';
  }
  return typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
}

const EMPTY_MESSAGES: Message[] = [];

/** MR-56: max automatic retries after the first failed stream attempt */
export const MAX_RETRIES = 3;
/** MR-56: base delay for exponential backoff (ms) */
const BASE_DELAY_MS = 5000;
/** MR-63: idle threshold before marking stream as stale (ms) */
const STALE_THRESHOLD_MS = 30000;
/** Time threshold for refetching history on reconnect (ms) */
const HISTORY_REFETCH_THRESHOLD_MS = 10000;
/** Poll interval when waiting for a recovered run to complete (ms) */
const RECOVERY_POLL_INTERVAL_MS = 5000;
/** Max time to poll for recovery before giving up (ms) */
export const RECOVERY_POLL_TIMEOUT_MS = 120000;

/** Uniform random number in [0, 1) from the Web Crypto API. */
function randomFraction(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 0x100000000;
}

function computeRetryDelayMs(retryAttemptNumber: number): number {
  const capped = Math.min(BASE_DELAY_MS * 2 ** retryAttemptNumber, 30000);
  const jitter = randomFraction() * Math.min(capped * 0.25, 7500);
  return Math.floor(Math.min(capped + jitter, 30000));
}

async function isAgentReachable(): Promise<boolean> {
  try {
    const res = await fetch(buildAppPath('/api/health/agent'), {
      credentials: 'same-origin',
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return false;
    const data = await res.json() as { status?: string };
    return data.status !== 'unhealthy' && data.status !== 'unreachable';
  } catch {
    return false;
  }
}

/**
 * Classify HTTP status codes as non-recoverable (won't fix themselves by retrying).
 * 4xx errors are client errors, 500 is usually a config/code bug.
 * 502, 503, 504 are transient — keep polling.
 */
export function isNonRecoverableHttpStatus(status: number): boolean {
  if (status >= 400 && status < 500) return true;
  if (status === 500) return true;
  return false;
}

/** Retry classification for an HTTP status; null when the status is not decisive. */
function recoverabilityForStatus(status: number): boolean | null {
  if (status === 429) return true;
  if (status >= 400 && status < 500) return false;
  if (status >= 500) return true;
  return null;
}

function isNetworkErrorMessage(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes('failed to fetch') ||
    lower.includes('networkerror') ||
    lower.includes('load failed') ||
    lower.includes('network request failed')
  );
}

function isRecoverableStreamError(error: Error): boolean {
  if (error.name === 'AbortError') return false;

  // Check .status property first (set by StreamingManager)
  const status = (error as any).status;
  if (typeof status === 'number') {
    const byStatus = recoverabilityForStatus(status);
    if (byStatus !== null) return byStatus;
  }

  // Fallback: check message for legacy format
  const msg = error.message;
  const httpMatch = msg.match(/HTTP error! status:\s*(\d+)/i);
  if (httpMatch) {
    const byCode = recoverabilityForStatus(Number.parseInt(httpMatch[1], 10));
    if (byCode !== null) return byCode;
  }
  if (error instanceof TypeError) return true;
  return isNetworkErrorMessage(msg);
}

const AGENT_UNAVAILABLE_MESSAGE = 'Agent is unavailable. Please try again.';

/** Streaming state for a run that has given up with an error. */
function failedStreamingState(error: string): Partial<StreamingState> {
  return {
    isLoading: false,
    isConnected: false,
    isThinking: false,
    isReconnecting: false,
    reconnectAttempt: 0,
    error,
  };
}

/** True for errors carrying an HTTP status that retrying will not fix. */
function isNonRecoverableError(err: unknown): err is Error {
  return err instanceof Error
    && Boolean((err as any).status)
    && isNonRecoverableHttpStatus((err as any).status);
}

/** Clear and forget the recovery poller interval, if any. */
function clearRecoveryInterval(intervalRef: { current: ReturnType<typeof setInterval> | null }): void {
  const id = intervalRef.current;
  intervalRef.current = null;
  if (id) clearInterval(id);
}

export function _startRecoveryPolling(
  threadId: string,
  dispatch: AppDispatch,
  onRecovered: (msgs: Message[]) => void,
  intervalRef: React.MutableRefObject<ReturnType<typeof setInterval> | null>,
  deadlineRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>,
  wasInterruptedRef: React.MutableRefObject<boolean>,
  pollIntervalMs: number,
  timeoutMs: number,
  originalErrorMessage?: string,
) {
  if (intervalRef.current) clearInterval(intervalRef.current);
  if (deadlineRef.current) clearTimeout(deadlineRef.current);
  wasInterruptedRef.current = true;
  let polling = false;
  let expired = false;

  const stopPolling = () => {
    if (deadlineRef.current) { clearTimeout(deadlineRef.current); deadlineRef.current = null; }
    if (intervalRef.current) clearInterval(intervalRef.current);
    intervalRef.current = null;
  };

  deadlineRef.current = setTimeout(() => {
    expired = true;
    deadlineRef.current = null;
    if (intervalRef.current) clearInterval(intervalRef.current);
    intervalRef.current = null;
    dispatch(updateStreamingState({
      chatId: threadId,
      state: failedStreamingState(originalErrorMessage || AGENT_UNAVAILABLE_MESSAGE),
    }));
  }, timeoutMs);

  const pollOnce = async () => {
    const { messages: msgs, interrupt, interrupts } = await getThreadStateAndInterrupt(threadId);
    if (expired || intervalRef.current !== myInterval) return;
    if (interrupt) {
      stopPolling();
      wasInterruptedRef.current = false;
      dispatch(updateStreamingState({
        chatId: threadId,
        state: {
          pendingInterrupts: interrupts ?? [enrichInterrupt(interrupt)],
          isLoading: false,
          isThinking: false,
        },
      }));
      return;
    }

    if (msgs.length === 0) return;
    const lastMsg = msgs[msgs.length - 1];
    if (lastMsg.type === 'ai' && lastMsg.content) {
      stopPolling();
      wasInterruptedRef.current = false;
      onRecovered(msgs);
    }
  };

  const handlePollError = (caughtErr: unknown) => {
    // Transient error (502, 503, 504, network) — keep polling
    if (!isNonRecoverableError(caughtErr)) return;
    // Non-recoverable server error (e.g. model config, 4xx, 500) — stop polling, show error
    stopPolling();
    dispatch(updateStreamingState({
      chatId: threadId,
      state: failedStreamingState(caughtErr.message || originalErrorMessage || AGENT_UNAVAILABLE_MESSAGE),
    }));
  };

  const myInterval = intervalRef.current = setInterval(async () => {
    if (polling || expired) return;
    polling = true;
    try {
      await pollOnce();
    } catch (caughtErr) {
      handlePollError(caughtErr);
    } finally {
      polling = false;
    }
  }, pollIntervalMs);
}

function nextStreamingPartialForStatus(status: StreamStatus): Partial<StreamingState> | null {
  switch (status) {
    case 'connecting':
      return {
        isLoading: true,
        isConnected: false,
        error: null,
        isThinking: false,
      };
    case 'streaming':
      return {
        isConnected: true,
        isLoading: true,
      };
    case 'idle':
      return {
        isLoading: false,
        isConnected: false,
        error: null,
        isThinking: false,
        currentRunId: null,
      };
    case 'cancelled':
      return {
        isLoading: false,
        isConnected: false,
        error: null,
        isThinking: false,
      };
    case 'error':
      return { isThinking: false };
  }
}

type Ref<T> = { current: T };
type McpEvent = { tool: string; status: string; timestamp: number };
type StreamOutcome = 'success' | 'cancelled' | 'failed';

interface StreamClock {
  streamStartTime: number | null;
  firstTokenTime: number | null;
  streamEndTime: number | null;
}

interface StreamTiming {
  streamStartTime: number;
  firstTokenTime: number | null;
  streamEndTime: number;
  timeToFirstTokenMs: number | null;
  totalDurationMs: number;
}

/** Refs/setters shared by the submit and resume stream callbacks (all stable across renders). */
interface BaseStreamContext {
  dispatch: AppDispatch;
  threadId: string;
  managerRef: Ref<StreamingManager | null>;
  isStreamingTokensRef: Ref<boolean>;
  lastTokenTimeRef: Ref<number>;
  setMcpEvents: React.Dispatch<React.SetStateAction<McpEvent[]>>;
  setTraceId: React.Dispatch<React.SetStateAction<string | null>>;
}

/** Everything one `submit` call needs; built per call so `threadId` stays the submitted one. */
interface SubmitContext extends BaseStreamContext {
  initialMessageCount: number;
  userCancelledRef: Ref<boolean>;
  streamEndedWithInterruptRef: Ref<boolean>;
  lastStreamErrorRef: Ref<Error | null>;
  lastSuccessfulConnectionRef: Ref<number>;
  threadIdRef: Ref<string>;
  chatRef: Ref<ReturnType<typeof selectChatById>>;
  messagesRef: Ref<Message[]>;
  recoveryIntervalRef: React.MutableRefObject<ReturnType<typeof setInterval> | null>;
  recoveryDeadlineRef: React.MutableRefObject<ReturnType<typeof setTimeout> | null>;
  reconnectTimersRef: Ref<Array<ReturnType<typeof setTimeout>>>;
  wasInterruptedRef: React.MutableRefObject<boolean>;
  streamClockRef: Ref<StreamClock>;
  setIsStreamStale: React.Dispatch<React.SetStateAction<boolean>>;
  setRetryCount: React.Dispatch<React.SetStateAction<number>>;
  setLastStreamTiming: React.Dispatch<React.SetStateAction<StreamTiming | null>>;
  setWasInterrupted: (v: boolean) => void;
  setMessages: (msgs: Message[]) => void;
  clearReconnectTimers: () => void;
  handleStreamActivityStatus: (status: StreamStatus) => void;
}

const RECOVERED_STREAMING_STATE: Partial<StreamingState> = {
  error: null,
  isLoading: false,
  isConnected: false,
  isThinking: false,
  isReconnecting: false,
  reconnectAttempt: 0,
};

function readStreamUserContext(): { token: string | undefined; userId: string; apiUrl: string } {
  return {
    token: typeof window.USER_DATA.accessToken === 'string' ? window.USER_DATA.accessToken : undefined,
    userId: typeof window.USER_DATA.preferred_username === 'string' ? window.USER_DATA.preferred_username : '',
    apiUrl: typeof window.APP_DATA?.apiUrl === 'string' ? window.APP_DATA.apiUrl : '',
  };
}

function discardDraftMessage(ctx: BaseStreamContext): void {
  if (ctx.isStreamingTokensRef.current) {
    ctx.dispatch(removeLastMessageFromChat({ chatId: ctx.threadId }));
    ctx.isStreamingTokensRef.current = false;
  }
}

type ToolMessage = Extract<Message, { type: 'tool' }>;
type AiMessage = Extract<Message, { type: 'ai' }>;

function dispatchToolResultMessage(ctx: BaseStreamContext, m: ToolMessage): void {
  ctx.dispatch(
    mergeToolResult({
      chatId: ctx.threadId,
      toolCallId: m.tool_call_id,
      content: m.content,
      status: (m as Record<string, unknown>).status as string | undefined,
      mcpApp: (m as { mcpApp?: Record<string, unknown> }).mcpApp,
      artifact: (m as { artifact?: unknown }).artifact,
    }),
  );
  ctx.dispatch(updateStreamingState({ chatId: ctx.threadId, state: { activeSubAgent: null } }));
}

function isToolCallingAiMessage(m: Message): m is AiMessage {
  return m.type === 'ai' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
}

function dispatchActiveSubAgent(ctx: BaseStreamContext, m: AiMessage): void {
  const subAgentTc = m.tool_calls?.find((tc: { name: string; args?: Record<string, unknown> }) =>
    isSubAgentToolCall(tc),
  );
  if (!subAgentTc) return;
  ctx.dispatch(
    updateStreamingState({
      chatId: ctx.threadId,
      state: {
        activeSubAgent: {
          name: extractSubAgentName(subAgentTc),
          toolCallId: subAgentTc.id ?? '',
          status: 'delegating',
          startedAt: Date.now(),
        },
      },
    }),
  );
}

function handleStreamMessage(ctx: BaseStreamContext, m: Message, trackSubAgents: boolean): void {
  ctx.dispatch(updateStreamingState({ chatId: ctx.threadId, state: { isThinking: false } }));
  ctx.isStreamingTokensRef.current = false;
  if (m.type === 'human') return;
  if (isToolCallingAiMessage(m)) {
    ctx.dispatch(appendMessageToChat({ chatId: ctx.threadId, message: m }));
    if (trackSubAgents) dispatchActiveSubAgent(ctx, m);
    return;
  }
  if (m.type === 'tool') {
    dispatchToolResultMessage(ctx, m);
  }
}

/** Server-side messages beyond what the client has (recovery pollers). */
function hasNewServerMessages(ctx: SubmitContext, serverMsgs: Message[]): boolean {
  return serverMsgs.length > ctx.initialMessageCount && serverMsgs.length > ctx.messagesRef.current.length;
}

function isFinalAiResponse(last: Message | undefined): boolean {
  return Boolean(
    last?.type === 'ai' && last.content &&
    (!Array.isArray((last as any).tool_calls) || (last as any).tool_calls.length === 0),
  );
}

/** Recovery poller timed out: stop it and surface the last stream error. */
function expireRecoveryPoller(ctx: SubmitContext): void {
  clearRecoveryInterval(ctx.recoveryIntervalRef);
  ctx.dispatch(updateStreamingState({
    chatId: ctx.threadId,
    state: failedStreamingState(ctx.lastStreamErrorRef.current?.message || AGENT_UNAVAILABLE_MESSAGE),
  }));
}

/** Recovery poller hit a non-recoverable HTTP error: stop it and surface that error. */
function failRecoveryPoller(ctx: SubmitContext, caughtErr: Error): void {
  clearRecoveryInterval(ctx.recoveryIntervalRef);
  ctx.lastStreamErrorRef.current = caughtErr;
  ctx.dispatch(updateStreamingState({
    chatId: ctx.threadId,
    state: failedStreamingState(caughtErr.message || AGENT_UNAVAILABLE_MESSAGE),
  }));
}

function applyRecoveredInterrupt(
  ctx: SubmitContext,
  serverMsgs: Message[],
  interrupt: InterruptInfo,
  interrupts: InterruptInfo[] | undefined,
): void {
  clearRecoveryInterval(ctx.recoveryIntervalRef);
  ctx.messagesRef.current = serverMsgs;
  ctx.dispatch(updateChat({ id: ctx.threadId, updates: { messages: serverMsgs } }));
  ctx.dispatch(updateStreamingState({
    chatId: ctx.threadId,
    state: {
      ...RECOVERED_STREAMING_STATE,
      pendingInterrupts: interrupts ?? [enrichInterrupt(interrupt)],
    },
  }));
  ctx.setWasInterrupted(false);
}

function isRecoveryPollDue(ctx: SubmitContext, isCurrent: boolean): boolean {
  return isCurrent && !ctx.userCancelledRef.current && Boolean(ctx.threadId);
}

/** One tick of the poller started from onError (recoverable stream error). */
async function errorRecoveryPollOnce(ctx: SubmitContext): Promise<void> {
  const { dispatch, threadId } = ctx;
  const { messages: serverMsgs, interrupt, interrupts } = await getThreadStateAndInterrupt(threadId);

  if (interrupt) {
    applyRecoveredInterrupt(ctx, serverMsgs, interrupt, interrupts);
    return;
  }
  if (!hasNewServerMessages(ctx, serverMsgs)) return;
  ctx.messagesRef.current = serverMsgs;
  dispatch(updateChat({ id: threadId, updates: { messages: serverMsgs } }));
  dispatch(resolveAllPendingToolCalls({ chatId: threadId }));
  if (isFinalAiResponse(serverMsgs[serverMsgs.length - 1])) {
    clearRecoveryInterval(ctx.recoveryIntervalRef);
    ctx.managerRef.current?.cancel();
    dispatch(updateStreamingState({ chatId: threadId, state: { ...RECOVERED_STREAMING_STATE } }));
    ctx.setWasInterrupted(false);
  }
}

function startErrorRecoveryPoller(ctx: SubmitContext, finish: (r: StreamOutcome) => void): void {
  const pollStart = Date.now();
  let polling = false;
  ctx.recoveryIntervalRef.current = setInterval(async () => {
    if (polling) return;
    if (!isRecoveryPollDue(ctx, Boolean(ctx.recoveryIntervalRef.current))) return;
    if (Date.now() - pollStart > RECOVERY_POLL_TIMEOUT_MS) {
      expireRecoveryPoller(ctx);
      return;
    }
    polling = true;
    try {
      await errorRecoveryPollOnce(ctx);
    } catch (caughtErr) {
      // Transient errors (502, 503, 504, network) — keep polling
      if (isNonRecoverableError(caughtErr)) {
        failRecoveryPoller(ctx, caughtErr);
        finish('failed');
      }
    } finally {
      polling = false;
    }
  }, RECOVERY_POLL_INTERVAL_MS);
}

/** One tick of the poller started from onDone when the response looked incomplete. */
async function doneRecoveryPollOnce(ctx: SubmitContext, myInterval: ReturnType<typeof setInterval>): Promise<void> {
  const { dispatch, threadId } = ctx;
  const { messages: serverMsgs, interrupt, interrupts } = await getThreadStateAndInterrupt(threadId);
  if (ctx.recoveryIntervalRef.current !== myInterval) return;

  if (interrupt) {
    applyRecoveredInterrupt(ctx, serverMsgs, interrupt, interrupts);
    return;
  }
  if (!hasNewServerMessages(ctx, serverMsgs)) return;
  clearRecoveryInterval(ctx.recoveryIntervalRef);
  ctx.managerRef.current?.cancel();
  ctx.messagesRef.current = serverMsgs;
  dispatch(updateChat({ id: threadId, updates: { messages: serverMsgs } }));
  dispatch(resolveAllPendingToolCalls({ chatId: threadId }));
  dispatch(updateStreamingState({ chatId: threadId, state: { ...RECOVERED_STREAMING_STATE } }));
  ctx.setWasInterrupted(false);
}

function startDoneRecoveryPoller(ctx: SubmitContext): void {
  const pollStart = Date.now();
  let polling = false;
  const myInterval = ctx.recoveryIntervalRef.current = setInterval(async () => {
    if (polling) return;
    if (!isRecoveryPollDue(ctx, ctx.recoveryIntervalRef.current === myInterval)) return;
    if (Date.now() - pollStart > RECOVERY_POLL_TIMEOUT_MS) {
      expireRecoveryPoller(ctx);
      return;
    }
    polling = true;
    try {
      await doneRecoveryPollOnce(ctx, myInterval);
    } catch (caughtErr) {
      // Transient errors (502, 503, 504, network) — keep polling
      if (ctx.recoveryIntervalRef.current === myInterval && isNonRecoverableError(caughtErr)) {
        failRecoveryPoller(ctx, caughtErr);
      }
    } finally {
      polling = false;
    }
  }, RECOVERY_POLL_INTERVAL_MS);
}

/** One tick of the fallback poller started after all retries failed. */
async function fallbackRecoveryPollOnce(ctx: SubmitContext): Promise<void> {
  const { dispatch, threadId } = ctx;
  const serverMsgs = await getThreadState(threadId);
  if (serverMsgs.length <= ctx.messagesRef.current.length) return;
  clearRecoveryInterval(ctx.recoveryIntervalRef);
  ctx.managerRef.current?.cancel();
  ctx.messagesRef.current = serverMsgs;
  dispatch(updateChat({ id: threadId, updates: { messages: serverMsgs } }));
  dispatch(resolveAllPendingToolCalls({ chatId: threadId }));
  dispatch(updateStreamingState({ chatId: threadId, state: { error: null, isLoading: false, isConnected: false, isThinking: false } }));
  ctx.setWasInterrupted(false);
}

function startFallbackRecoveryPoller(ctx: SubmitContext): void {
  const pollStart = Date.now();
  let polling = false;
  ctx.recoveryIntervalRef.current = setInterval(async () => {
    if (polling) return;
    if (!isRecoveryPollDue(ctx, Boolean(ctx.recoveryIntervalRef.current))) return;
    if (Date.now() - pollStart > RECOVERY_POLL_TIMEOUT_MS) {
      expireRecoveryPoller(ctx);
      return;
    }
    polling = true;
    try {
      await fallbackRecoveryPollOnce(ctx);
    } catch (caughtErr) {
      // Transient errors (502, 503, 504, network) — keep polling
      if (isNonRecoverableError(caughtErr)) failRecoveryPoller(ctx, caughtErr);
    } finally {
      polling = false;
    }
  }, RECOVERY_POLL_INTERVAL_MS);
}

function dispatchReconnectIndicator(ctx: SubmitContext, chatId: string, step: number, dropped: boolean): void {
  if (ctx.userCancelledRef.current) return;
  ctx.dispatch(
    updateStreamingState({
      chatId,
      state: {
        error: null,
        isLoading: true,
        isConnected: false,
        isReconnecting: true,
        reconnectAttempt: step,
        streamDroppedMidResponse: dropped,
      },
    }),
  );
}

/** Agent is down: show staged "reconnecting" attempts while the recovery poller runs. */
function scheduleReconnectIndicators(ctx: SubmitContext): void {
  const tid = ctx.threadIdRef.current;
  const dropped = ctx.isStreamingTokensRef.current;
  ctx.clearReconnectTimers();
  for (let step = 1; step <= MAX_RETRIES; step++) {
    const timerId = setTimeout(() => dispatchReconnectIndicator(ctx, tid, step, dropped), (step - 1) * 15000);
    ctx.reconnectTimersRef.current.push(timerId);
  }
  ctx.setWasInterrupted(true);
}

function reportUnrecoverableStreamError(ctx: SubmitContext, error: Error): void {
  const { dispatch, threadId } = ctx;
  dispatch(resolveAllPendingToolCalls({ chatId: threadId, status: 'error', errorMessage: error.message }));
  dispatch(
    updateStreamingState({
      chatId: threadId,
      state: {
        error: error.message,
        isLoading: false,
        isConnected: false,
        isThinking: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        streamDroppedMidResponse: false,
      },
    }),
  );
  ctx.setWasInterrupted(true);
}

async function handleSubmitStreamError(
  ctx: SubmitContext,
  attempt: number,
  error: Error,
  finish: (r: StreamOutcome) => void,
): Promise<void> {
  ctx.lastStreamErrorRef.current = error;
  const recoverable = isRecoverableStreamError(error);
  if (recoverable && !ctx.recoveryIntervalRef.current && ctx.threadId) {
    startErrorRecoveryPoller(ctx, finish);
  }
  const agentUp = await isAgentReachable();
  const canRetry =
    agentUp && recoverable && attempt < MAX_RETRIES && !ctx.userCancelledRef.current;
  if (canRetry) {
    ctx.dispatch(
      updateStreamingState({
        chatId: ctx.threadId,
        state: {
          error: null,
          isLoading: true,
          isConnected: false,
        },
      }),
    );
  } else if (!agentUp && recoverable) {
    scheduleReconnectIndicators(ctx);
  } else {
    reportUnrecoverableStreamError(ctx, error);
  }
  finish('failed');
}

function recordStreamTiming(ctx: SubmitContext, status: StreamStatus): void {
  const clock = ctx.streamClockRef.current;
  if (status === 'connecting') {
    ctx.setLastStreamTiming(null);
    clock.streamStartTime = Date.now();
    clock.firstTokenTime = null;
    clock.streamEndTime = null;
  }
  if (status !== 'idle' && status !== 'cancelled' && status !== 'error') return;
  const end = Date.now();
  clock.streamEndTime = end;
  const { streamStartTime, firstTokenTime } = clock;
  if (streamStartTime != null) {
    ctx.setLastStreamTiming({
      streamStartTime,
      firstTokenTime,
      streamEndTime: end,
      timeToFirstTokenMs:
        firstTokenTime != null ? firstTokenTime - streamStartTime : null,
      totalDurationMs: end - streamStartTime,
    });
  }
}

function handleSubmitStatusChange(ctx: SubmitContext, status: StreamStatus, finish: (r: StreamOutcome) => void): void {
  recordStreamTiming(ctx, status);
  if (status === 'cancelled') {
    finish('cancelled');
  }
  ctx.handleStreamActivityStatus(status);
  if (status === 'error') {
    ctx.dispatch(updateStreamingState({ chatId: ctx.threadId, state: { isThinking: false } }));
    return;
  }
  const partial = nextStreamingPartialForStatus(status);
  if (partial) {
    ctx.dispatch(updateStreamingState({ chatId: ctx.threadId, state: partial }));
  }
}

function handleSubmitStreamDone(ctx: SubmitContext, finish: (r: StreamOutcome) => void): void {
  const { dispatch, threadId } = ctx;
  if (ctx.streamEndedWithInterruptRef.current) {
    ctx.lastSuccessfulConnectionRef.current = Date.now();
    clearRecoveryInterval(ctx.recoveryIntervalRef);
    dispatch(updateStreamingState({ chatId: threadId, state: {
      isLoading: false, isConnected: false, isThinking: false, isReconnecting: false,
      reconnectAttempt: 0, streamDroppedMidResponse: false,
    } }));
    finish('success');
    return;
  }
  dispatch(resolveAllPendingToolCalls({ chatId: threadId }));
  ctx.lastSuccessfulConnectionRef.current = Date.now();
  const gotFullResponse = ctx.messagesRef.current.length > ctx.initialMessageCount + 1;
  if (gotFullResponse && ctx.recoveryIntervalRef.current) {
    clearRecoveryInterval(ctx.recoveryIntervalRef);
  } else if (!gotFullResponse && !ctx.recoveryIntervalRef.current && threadId) {
    startDoneRecoveryPoller(ctx);
  }
  const state: Partial<StreamingState> = gotFullResponse
    ? {
        isLoading: false,
        isConnected: false,
        isThinking: false,
        isReconnecting: false,
        reconnectAttempt: 0,
        streamDroppedMidResponse: false,
      }
    : {
        isLoading: true,
        isConnected: false,
        isReconnecting: true,
        reconnectAttempt: 1,
        streamDroppedMidResponse: ctx.isStreamingTokensRef.current,
      };
  dispatch(updateStreamingState({ chatId: threadId, state }));
  finish(gotFullResponse ? 'success' : 'failed');
}

function buildSubmitCallbacks(
  ctx: SubmitContext,
  attempt: number,
  finish: (r: StreamOutcome) => void,
): StreamCallback {
  const { dispatch, threadId } = ctx;
  return {
    onToken(content, messageId, part, replace) {
      ctx.lastTokenTimeRef.current = Date.now();
      ctx.lastSuccessfulConnectionRef.current = Date.now();
      ctx.setIsStreamStale(false);
      if (ctx.streamClockRef.current.firstTokenTime == null) {
        ctx.streamClockRef.current.firstTokenTime = Date.now();
      }
      dispatchStreamToken(dispatch, threadId, content, messageId, part, ctx.isStreamingTokensRef, replace);
    },
    onDraftDiscard() {
      discardDraftMessage(ctx);
    },
    onMessage(m) {
      handleStreamMessage(ctx, m, true);
    },
    onInterrupt(interrupt) {
      ctx.streamEndedWithInterruptRef.current = true;
      dispatch(
        updateStreamingState({
          chatId: threadId,
          state: { pendingInterrupt: enrichInterrupt(interrupt) },
        }),
      );
    },
    onError(error) {
      return handleSubmitStreamError(ctx, attempt, error, finish);
    },
    onStatusChange(status) {
      handleSubmitStatusChange(ctx, status, finish);
    },
    onDone() {
      handleSubmitStreamDone(ctx, finish);
    },
    onMcpStatus(evt) {
      ctx.setMcpEvents((prev) => [...prev, evt]);
    },
    onMetadata(data) {
      ctx.setTraceId(data.trace_id);
    },
  };
}

/** Run one stream attempt; resolves once with how it ended. */
function runStreamAttempt(
  ctx: SubmitContext,
  manager: StreamingManager,
  streamRequest: StreamRequest,
  attempt: number,
): Promise<StreamOutcome> {
  return new Promise<StreamOutcome>((resolve) => {
    let settled = false;
    const finish = (r: StreamOutcome) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };

    ctx.lastStreamErrorRef.current = null;
    ctx.streamEndedWithInterruptRef.current = false;

    const callbacks = buildSubmitCallbacks(ctx, attempt, finish);

    manager.stream(
      { ...streamRequest, projectId: ctx.chatRef.current?.project_id },
      callbacks,
    ).then(() => {
      if (settled) return;
      if (!ctx.streamEndedWithInterruptRef.current) {
        ctx.dispatch(resolveAllPendingToolCalls({ chatId: ctx.threadId }));
      }
      finish('success');
    }).catch((err: Error) => {
      ctx.lastStreamErrorRef.current = err;
      finish('failed');
    });
  });
}

/** Mark a retry in the UI and roll back a half-streamed AI message. */
function markRetryAttempt(ctx: SubmitContext, attempt: number, clones: Message[]): void {
  ctx.dispatch(
    updateStreamingState({
      chatId: ctx.threadId,
      state: {
        isReconnecting: true,
        reconnectAttempt: attempt,
        streamDroppedMidResponse: ctx.isStreamingTokensRef.current,
      },
    }),
  );

  // Remove incomplete AI message if stream dropped mid-response
  if (ctx.isStreamingTokensRef.current) {
    ctx.dispatch(updateChat({ id: ctx.threadId, updates: { messages: clones } }));
    ctx.isStreamingTokensRef.current = false;
  }
}

/** Refetch conversation history on reconnect after a long disconnect. */
async function refetchHistoryOnReconnect(ctx: SubmitContext, clones: Message[]): Promise<void> {
  try {
    const history = await getThreadState(ctx.threadId);
    if (history.length > 0) {
      const pendingMsg = clones[clones.length - 1];
      const serverHasPending =
        pendingMsg?.type === 'human' &&
        history.some((m) => m.type === 'human' && m.content === pendingMsg.content);
      const merged = serverHasPending ? history : [...history, pendingMsg];
      ctx.dispatch(updateChat({ id: ctx.threadId, updates: { messages: merged } }));
    }
  } catch (err) {
    console.warn('[useStreamingAPI] Failed to refetch conversation history on reconnect', err);
  }
}

function shouldRetryStream(ctx: SubmitContext, err: Error | null, attempt: number): boolean {
  return err !== null && isRecoverableStreamError(err) && attempt < MAX_RETRIES && !ctx.userCancelledRef.current;
}

function applyRecoveredMessages(ctx: SubmitContext, msgs: Message[]): void {
  if (msgs.length === 0) return;
  ctx.dispatch(updateChat({
    id: ctx.threadIdRef.current,
    updates: { messages: msgs },
  }));
  ctx.setMessages(msgs.map(m => JSON.parse(JSON.stringify(m))));
  ctx.dispatch(updateStreamingState({
    chatId: ctx.threadIdRef.current,
    state: { isLoading: false, isThinking: false, error: null },
  }));
}

/**
 * Stream failed for good. For recoverable errors (network, 5xx), start recovery polling
 * in case the agent recovers (LeaseReaper). For non-recoverable errors
 * (config issues, 4xx), show the error immediately.
 */
function reportFinalStreamFailure(ctx: SubmitContext, err: Error | null): void {
  if (!err || ctx.userCancelledRef.current) return;
  if (isRecoverableStreamError(err)) {
    _startRecoveryPolling(
      ctx.threadIdRef.current,
      ctx.dispatch,
      (msgs) => applyRecoveredMessages(ctx, msgs),
      ctx.recoveryIntervalRef,
      ctx.recoveryDeadlineRef,
      ctx.wasInterruptedRef,
      RECOVERY_POLL_INTERVAL_MS,
      RECOVERY_POLL_TIMEOUT_MS,
      ctx.lastStreamErrorRef.current?.message,
    );
    return;
  }
  // Non-recoverable error — show immediately, no polling
  ctx.dispatch(updateStreamingState({
    chatId: ctx.threadIdRef.current,
    state: failedStreamingState(err.message || 'Agent encountered an error.'),
  }));
}

/** Stream with automatic retries; returns the outcome of the last attempt. */
async function runStreamWithRetries(
  ctx: SubmitContext,
  manager: StreamingManager,
  streamRequest: StreamRequest,
  clones: Message[],
): Promise<StreamOutcome> {
  let lastOutcome: StreamOutcome = 'failed';
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (ctx.userCancelledRef.current) {
      break;
    }

    if (attempt > 0) {
      markRetryAttempt(ctx, attempt, clones);
      // Refetch conversation history on reconnect if connection was lost for > 10s
      if (Date.now() - ctx.lastSuccessfulConnectionRef.current > HISTORY_REFETCH_THRESHOLD_MS) {
        await refetchHistoryOnReconnect(ctx, clones);
      }
    }

    const outcome = await runStreamAttempt(ctx, manager, streamRequest, attempt);
    lastOutcome = outcome;
    if (outcome === 'success' || outcome === 'cancelled') {
      break;
    }

    const err = ctx.lastStreamErrorRef.current;
    if (!shouldRetryStream(ctx, err, attempt)) {
      reportFinalStreamFailure(ctx, err);
      break;
    }

    ctx.setRetryCount(attempt + 1);
    await new Promise<void>((r) => setTimeout(r, computeRetryDelayMs(attempt + 1)));
  }
  return lastOutcome;
}

function moveClientChatToProject(dispatch: AppDispatch, threadId: string, projectId: string | null | undefined): void {
  if (!projectId) return;
  void dispatch(assignThreadToProjectThunk({ threadId, projectId }))
    .unwrap()
    .catch(() => {
      dispatch(addToast({ title: 'Failed to move conversation', variant: 'danger' }));
    });
}

/** Clear reconnect timers, recovery poller/deadline and stale-stream detection. */
function clearSubmitTimers(ctx: SubmitContext, staleIntervalRef: Ref<ReturnType<typeof setInterval> | null>): void {
  ctx.clearReconnectTimers();
  if (ctx.recoveryIntervalRef.current) {
    clearInterval(ctx.recoveryIntervalRef.current);
    ctx.recoveryIntervalRef.current = null;
  }
  if (ctx.recoveryDeadlineRef.current) {
    clearTimeout(ctx.recoveryDeadlineRef.current);
    ctx.recoveryDeadlineRef.current = null;
  }
  ctx.setIsStreamStale(false);
  ctx.setMcpEvents([]);
  ctx.setTraceId(null);
  ctx.setLastStreamTiming(null);
  ctx.streamClockRef.current = {
    streamStartTime: null,
    firstTokenTime: null,
    streamEndTime: null,
  };
  if (staleIntervalRef.current != null) {
    clearInterval(staleIntervalRef.current);
    staleIntervalRef.current = null;
  }
}

type ResumeResponse = string | { decisions: Array<{ type: 'approve' | 'reject'; message?: string }> };

interface ResumeOutcome {
  sawNewInterrupt: boolean;
  failure: Error | null;
}

function assertResumable(
  pending: InterruptInfo[],
  interruptId: string,
  response: ResumeResponse,
): void {
  const target = pending.find(item => item.id === interruptId);
  if (!interruptId || !target || !target.resumable) {
    throw new Error('This approval is no longer pending. Refresh the conversation.');
  }
  if (typeof response !== 'string' && typeof target.value === 'object' &&
      target.value.action_requests?.length !== response.decisions.length) {
    throw new Error('Provide one decision for each requested action.');
  }
}

function buildResumeCallbacks(
  ctx: BaseStreamContext,
  interruptId: string,
  remaining: Map<string, InterruptInfo>,
  outcome: ResumeOutcome,
): StreamCallback {
  const { dispatch, threadId } = ctx;
  return {
    onToken(content, messageId, part, replace) {
      ctx.lastTokenTimeRef.current = Date.now();
      dispatchStreamToken(dispatch, threadId, content, messageId, part, ctx.isStreamingTokensRef, replace);
    },
    onDraftDiscard() {
      discardDraftMessage(ctx);
    },
    onMessage(m) {
      handleStreamMessage(ctx, m, false);
    },
    onInterrupt(interrupt) {
      const item = enrichInterrupt(interrupt);
      if (item.id === interruptId) return;
      outcome.sawNewInterrupt = true;
      remaining.set(item.id, item);
      dispatch(updateStreamingState({
        chatId: threadId,
        state: { pendingInterrupt: item, isConnected: false, isThinking: false },
      }));
      ctx.managerRef.current?.cancel();
    },
    onError(error) { outcome.failure = error; },
    onStatusChange(status) {
      const partial = nextStreamingPartialForStatus(status);
      if (partial) dispatch(updateStreamingState({ chatId: threadId, state: partial }));
    },
    onDone() {
      if (remaining.size === 0) dispatch(resolveAllPendingToolCalls({ chatId: threadId }));
    },
    onMcpStatus(evt) { ctx.setMcpEvents(prev => [...prev, evt]); },
    onMetadata(data) { ctx.setTraceId(data.trace_id); },
  };
}

/** After a resume surfaced a new pause, pull every pending interrupt from the server. */
async function collectServerInterrupts(
  dispatch: AppDispatch,
  threadId: string,
  remaining: Map<string, InterruptInfo>,
): Promise<void> {
  try {
    const state = await getThreadStateAndInterrupt(threadId);
    for (const item of (state.interrupts ?? []).map(enrichInterrupt)) {
      if (item.id) remaining.set(item.id, item);
    }
  } catch {
    dispatch(updateStreamingState({
      chatId: threadId,
      state: { error: 'Could not refresh approvals. The latest pause shown may be incomplete.' },
    }));
  }
}

function interruptsFromState(state: { interrupts?: InterruptInfo[]; interrupt?: InterruptInfo | null }): InterruptInfo[] {
  return (state.interrupts ?? (state.interrupt ? [state.interrupt] : [])).map(enrichInterrupt);
}

/**
 * Resume failed: resync pending approvals from the server (or restore the previous list).
 * Returns whether the user still needs to refresh before retrying.
 */
async function resyncAfterResumeFailure(
  dispatch: AppDispatch,
  threadId: string,
  pending: InterruptInfo[],
  pendingInterruptsRef: Ref<InterruptInfo[]>,
  error: unknown,
): Promise<boolean> {
  let needsRefresh = true;
  try {
    const state = await getThreadStateAndInterrupt(threadId);
    const refreshed = interruptsFromState(state);
    pendingInterruptsRef.current = refreshed;
    dispatch(updateChat({ id: threadId, updates: { messages: state.messages } }));
    dispatch(updateStreamingState({ chatId: threadId, state: { pendingInterrupts: refreshed } }));
    needsRefresh = false;
  } catch {
    pendingInterruptsRef.current = pending;
    dispatch(updateStreamingState({ chatId: threadId, state: { pendingInterrupts: pending } }));
  }
  const message = error instanceof Error ? error.message : 'Approval failed.';
  dispatch(updateStreamingState({ chatId: threadId, state: {
    error: needsRefresh ? `${message} Refresh the conversation before retrying.` : message,
  } }));
  return needsRefresh;
}

export function useStreamingAPI(threadId: string) {
  const dispatch = useAppDispatch();
  const chat = useAppSelector((state) => selectChatById(state, threadId));
  const streamingState = useAppSelector((state) => selectStreamingState(state, threadId));

  const alwaysAllowedTools = useAppSelector(selectAlwaysAllowedTools);

  const messages = useMemo(() => chat?.messages ?? EMPTY_MESSAGES, [chat?.messages]);
  // Keep messagesRef in sync for recovery polling
  useEffect(() => { messagesRef.current = messages; }, [messages]);

  const [streamEvents] = useState<StreamEvent[]>([]);
  const [retryCount, setRetryCount] = useState(0);
  const [isStreamStale, setIsStreamStale] = useState(false);
  const [wasInterrupted, setWasInterruptedState] = useState(false);
  const setWasInterrupted = useCallback((v: boolean) => { wasInterruptedRef.current = v; setWasInterruptedState(v); }, []);
  const [mcpEvents, setMcpEvents] = useState<McpEvent[]>([]);
  const [traceId, setTraceId] = useState<string | null>(null);
  const [lastStreamTiming, setLastStreamTiming] = useState<StreamTiming | null>(null);

  const managerRef = useRef<StreamingManager | null>(null);
  const streamClockRef = useRef<StreamClock>({ streamStartTime: null, firstTokenTime: null, streamEndTime: null });
  const isStreamingTokensRef = useRef<boolean>(false);
  const userCancelledRef = useRef(false);
  const streamEndedWithInterruptRef = useRef(false);
  const pendingInterruptsRef = useRef(streamingState.pendingInterrupts);
  pendingInterruptsRef.current = streamingState.pendingInterrupts;
  useEffect(() => {
    // Old entries have no interrupt identity and must never be replayed.
    try { localStorage.removeItem(`pending-decision:${threadId}`); } catch { /* unavailable */ }
  }, [threadId]);
  const lastStreamErrorRef = useRef<Error | null>(null);
  const lastTokenTimeRef = useRef<number>(0);
  const staleIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const lastSuccessfulConnectionRef = useRef<number>(Date.now());
  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;
  const chatRef = useRef(chat);
  chatRef.current = chat;
  const wasInterruptedRef = useRef(false);
  const messagesRef = useRef<Message[]>(EMPTY_MESSAGES);
  const recoveryIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const recoveryDeadlineRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectTimersRef = useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const clearReconnectTimers = useCallback(() => {
    for (const id of reconnectTimersRef.current) clearTimeout(id);
    reconnectTimersRef.current = [];
  }, []);

  if (!managerRef.current) {
    managerRef.current = getStreamingManager(threadId);
  }

  const handleStreamActivityStatus = useCallback((status: StreamStatus) => {
    if (status === 'connecting' || status === 'streaming') {
      if (staleIntervalRef.current != null) {
        clearInterval(staleIntervalRef.current);
        staleIntervalRef.current = null;
      }
      lastTokenTimeRef.current = Date.now();
      staleIntervalRef.current = setInterval(() => {
        const mgr = managerRef.current;
        const st = mgr?.getStatus();
        if (st !== 'connecting' && st !== 'streaming') {
          return;
        }
        if (Date.now() - lastTokenTimeRef.current > STALE_THRESHOLD_MS) {
          setIsStreamStale(true);
          console.warn(
            '[useStreamingAPI] No stream activity for over 30s while connected; the stream may be stalled.',
          );
        }
      }, 1000);
      return;
    }
    if (status === 'idle' || status === 'error' || status === 'cancelled') {
      if (staleIntervalRef.current != null) {
        clearInterval(staleIntervalRef.current);
        staleIntervalRef.current = null;
      }
      setIsStreamStale(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      clearReconnectTimers();
      if (recoveryIntervalRef.current) {
        clearInterval(recoveryIntervalRef.current);
        recoveryIntervalRef.current = null;
      }
      if (recoveryDeadlineRef.current) {
        clearTimeout(recoveryDeadlineRef.current);
        recoveryDeadlineRef.current = null;
      }
      if (staleIntervalRef.current != null) {
        clearInterval(staleIntervalRef.current);
        staleIntervalRef.current = null;
      }
    };
  }, [clearReconnectTimers]);

  useEffect(() => {
    if (!threadId) return;
    chatStorage.saveChatByThreadId(threadId, messages);
  }, [messages, threadId]);

  const setMessages = useCallback(
    (msgs: Message[]) => {
      const next = cloneMessages(msgs);
      dispatch(updateChat({ id: threadId, updates: { messages: next } }));
      chatStorage.saveChatByThreadId(threadId, next);
      isStreamingTokensRef.current = false;
    },
    [dispatch, threadId],
  );

  const submit = useCallback(
    async ({
      messages: submitted,
      mcpModelContext,
    }: {
      messages: Message[];
      /** One-shot MCP App context (ui/update-model-context); not stored in the chat bubble. */
      mcpModelContext?: string | null;
    }) => {
      const manager = managerRef.current;
      if (!manager || !threadId) return;

      userCancelledRef.current = false;
      setRetryCount(0);
      setWasInterrupted(false);
      const ctx: SubmitContext = {
        dispatch,
        threadId,
        initialMessageCount: messagesRef.current.length,
        managerRef,
        isStreamingTokensRef,
        lastTokenTimeRef,
        userCancelledRef,
        streamEndedWithInterruptRef,
        lastStreamErrorRef,
        lastSuccessfulConnectionRef,
        threadIdRef,
        chatRef,
        messagesRef,
        recoveryIntervalRef,
        recoveryDeadlineRef,
        reconnectTimersRef,
        wasInterruptedRef,
        streamClockRef,
        setIsStreamStale,
        setRetryCount,
        setLastStreamTiming,
        setMcpEvents,
        setTraceId,
        setWasInterrupted,
        setMessages,
        clearReconnectTimers,
        handleStreamActivityStatus,
      };

      // Clear any pending reconnect timers and recovery poller from previous run.
      clearSubmitTimers(ctx, staleIntervalRef);

      isStreamingTokensRef.current = false;

      const clones = cloneMessages(submitted);
      dispatch(updateChat({ id: threadId, updates: { messages: clones } }));
      chatStorage.saveChatByThreadId(threadId, clones);

      const messageText = mergeMessageWithMcpModelContext(
        serializeLastMessage(clones),
        mcpModelContext,
      );
      if (messageText === '') return;

      const { token, userId, apiUrl } = readStreamUserContext();

      dispatch(
        updateStreamingState({
          chatId: threadId,
          state: {
            currentRunId: `run-${Date.now()}`,
            error: null,
            pendingInterrupt: null,
            taskSteps: [],
          },
        }),
      );

      const streamRequest: StreamRequest = {
        message: messageText,
        threadId,
        userId,
        apiUrl,
        token,
        projectId: chatRef.current?.project_id,
      };
      const wasClientCreated = isClientCreatedChat(threadId);

      const lastOutcome = await runStreamWithRetries(ctx, manager, streamRequest, clones);

      if (lastOutcome === 'success' && wasClientCreated) {
        moveClientChatToProject(dispatch, threadId, chatRef.current?.project_id);
      }

      // After all retries: start a fallback recovery poller ONLY if
      // the stream failed (not on normal completions — that would waste
      // a getThreadState call on every successful message exchange).
      if (!userCancelledRef.current && !recoveryIntervalRef.current && lastOutcome === 'failed') {
        startFallbackRecoveryPoller(ctx);
      }
    },
    [dispatch, threadId, handleStreamActivityStatus, clearReconnectTimers, setMessages, setWasInterrupted],
  );

  /**
   * Check an incoming interrupt value against the always-allowed list.
   * Returns true if ALL action requests are auto-approved so the caller
   * can skip showing the banner entirely.
   */
  const checkAndAutoApprove = useCallback(
    (interruptValue: HITLInterruptValue): { allAutoApproved: boolean; decisions: Array<{ type: 'approve' | 'reject' }> } => {
      const allowed = new Set(alwaysAllowedTools);
      const decisions = interruptValue.action_requests.map((req) => {
        const subagentType = typeof req.args?.subagent_type === 'string' ? req.args.subagent_type : null;
        const isAllowed = allowed.has(req.name) || (subagentType !== null && allowed.has(subagentType));
        return { type: (isAllowed ? 'approve' : null) as 'approve' | null };
      });
      const allAutoApproved = decisions.every((d) => d.type === 'approve');
      return {
        allAutoApproved,
        decisions: decisions.map((d) => ({ type: d.type ?? 'approve' })),
      };
    },
    [alwaysAllowedTools],
  );

  /** All approval sources share one thread-scoped submission guard. */
  const resumeResponse = useCallback(
    async (interruptId: string, response: ResumeResponse) => {
      const manager = managerRef.current;
      if (!manager || !threadId) throw new Error('No active thread.');
      const pending = pendingInterruptsRef.current ?? [];
      assertResumable(pending, interruptId, response);
      manager.beginResume();
      const remaining = new Map(pending.filter(item => item.id !== interruptId).map(item => [item.id, item]));
      const answered = [...remaining.values()];
      pendingInterruptsRef.current = answered;
      dispatch(updateStreamingState({
        chatId: threadId,
        state: {
          isResuming: true,
          resumingInterruptId: interruptId,
          isLoading: true,
          error: null,
          pendingInterrupts: answered,
        },
      }));
      const outcome: ResumeOutcome = { sawNewInterrupt: false, failure: null };
      let needsRefresh = false;
      try {
        const callbacks = buildResumeCallbacks(
          { dispatch, threadId, managerRef, isStreamingTokensRef, lastTokenTimeRef, setMcpEvents, setTraceId },
          interruptId,
          remaining,
          outcome,
        );
        const { token, userId, apiUrl } = readStreamUserContext();
        await manager.stream({
          message: '', threadId,
          userId,
          apiUrl,
          token,
          resume: true,
          resumeResponses: { [interruptId]: response },
        }, callbacks);
        if (manager.getStatus() === 'cancelled' && !outcome.sawNewInterrupt) {
          outcome.failure = new Error('Approval submission was interrupted.');
        }
        if (outcome.failure) throw outcome.failure;
        if (outcome.sawNewInterrupt) {
          await collectServerInterrupts(dispatch, threadId, remaining);
        }
        const unresolved = [...remaining.values()];
        pendingInterruptsRef.current = unresolved;
        dispatch(updateStreamingState({ chatId: threadId, state: { pendingInterrupts: unresolved } }));
      } catch (error) {
        needsRefresh = true;
        needsRefresh = await resyncAfterResumeFailure(dispatch, threadId, pending, pendingInterruptsRef, error);
        throw error;
      } finally {
        manager.endResume(needsRefresh);
        dispatch(updateStreamingState({
          chatId: threadId,
          state: { isResuming: false, resumingInterruptId: null, isLoading: false, isConnected: false, isThinking: false },
        }));
      }
    }, [dispatch, threadId],
  );

  const resumeWithDecisions = useCallback(
    (decisions: Array<{ type: 'approve' | 'reject'; message?: string }>, interruptId: string) =>
      resumeResponse(interruptId, { decisions }),
    [resumeResponse],
  );
  const resumeInterrupt = useCallback(
    (response: string, interruptId: string) => resumeResponse(interruptId, response),
    [resumeResponse],
  );

  const refreshInterrupts = useCallback(async () => {
    const manager = managerRef.current;
    if (!manager) return;
    const generation = manager.getResumeGeneration();
    if (!manager.canApplyRefresh(generation)) return;
    const state = await getThreadStateAndInterrupt(threadId);
    if (manager !== managerRef.current || !manager.canApplyRefresh(generation)) return;
    const pending = interruptsFromState(state);
    pendingInterruptsRef.current = pending;
    manager.approvalsRefreshed();
    dispatch(updateChat({ id: threadId, updates: { messages: state.messages } }));
    dispatch(updateStreamingState({ chatId: threadId, state: { pendingInterrupts: pending, error: null } }));
  }, [dispatch, threadId]);

  const stop = useCallback(() => {
    userCancelledRef.current = true;
    managerRef.current?.cancel();
    dispatch(resolveAllPendingToolCalls({ chatId: threadId, status: 'cancelled' }));
    clearReconnectTimers();
    if (recoveryIntervalRef.current) {
      clearInterval(recoveryIntervalRef.current);
      recoveryIntervalRef.current = null;
    }
    if (recoveryDeadlineRef.current) {
      clearTimeout(recoveryDeadlineRef.current);
      recoveryDeadlineRef.current = null;
    }
    dispatch(
      updateStreamingState({
        chatId: threadId,
        state: {
          isLoading: false,
          isConnected: false,
          isThinking: false,
          isReconnecting: false,
          reconnectAttempt: 0,
          streamDroppedMidResponse: false,
        },
      }),
    );
  }, [dispatch, threadId, clearReconnectTimers]);

  return {
    messages,
    streamEvents,
    isLoading: streamingState.isLoading,
    pendingInterrupt: streamingState.pendingInterrupt,
    pendingInterrupts: streamingState.pendingInterrupts,
    isResuming: streamingState.isResuming,
    resumingInterruptId: streamingState.resumingInterruptId,
    refreshInterrupts,
    taskSteps: streamingState.taskSteps,
    submit,
    resumeWithDecisions,
    checkAndAutoApprove,
    resumeInterrupt,
    stop,
    setMessages,
    retryCount,
    isStreamStale,
    wasInterrupted,
    mcpEvents,
    traceId,
    streamStartTime: lastStreamTiming?.streamStartTime ?? null,
    firstTokenTime: lastStreamTiming?.firstTokenTime ?? null,
    streamEndTime: lastStreamTiming?.streamEndTime ?? null,
    timeToFirstToken:
      lastStreamTiming?.timeToFirstTokenMs != null
        ? lastStreamTiming.timeToFirstTokenMs
        : null,
    totalDuration:
      lastStreamTiming?.totalDurationMs != null ? lastStreamTiming.totalDurationMs : null,
  };
}
