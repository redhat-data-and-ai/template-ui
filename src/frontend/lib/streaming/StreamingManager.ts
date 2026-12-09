import type { Message } from '@langchain/langgraph-sdk';

import { parseRetryAfterSeconds, triggerRateLimit } from '@/services/authenticated-fetch';
import { unmarkChatAsClientCreated } from '@/services/newChatTracker';
import { buildAgentApiUrl } from '../app-paths';
import type { HITLInterruptValue, InterruptResponses } from '@/types/deep-agent';

import type { SSEEvent } from './SSEProcessor';
import { SSEProcessor } from './SSEProcessor';

export interface StreamRequest {
  message: string;
  threadId: string;
  userId: string;
  apiUrl: string;
  token?: string;
  projectId?: string | null;
  resume?: boolean;
  resumeResponses?: InterruptResponses;
}

export type StreamStatus = 'idle' | 'connecting' | 'streaming' | 'error' | 'cancelled';

export interface InterruptPayload {
  id?: string;
  value: HITLInterruptValue | string;
  resumable: boolean;
}

export type McpStreamStatusEvent = {
  tool: string;
  status: string;
  timestamp: number;
};

export type StreamMetadataPayload = {
  run_id: string;
  trace_id: string;
  thread_id: string;
};

export type StreamCallback = {
  onToken: (content: string, messageId?: string, part?: 'thinking' | 'text', replace?: boolean) => void;
  onDraftDiscard?: () => void;
  onMessage: (message: Message) => void;
  onInterrupt: (interrupt: InterruptPayload) => void;
  onError: (error: Error) => void | Promise<void>;
  onStatusChange: (status: StreamStatus) => void;
  onDone: () => void;
  onMcpStatus?: (event: McpStreamStatusEvent) => void;
  onMetadata?: (data: StreamMetadataPayload) => void;
};

type ChunkData = Extract<SSEEvent, { kind: 'chunk' }>['data'];
type TokenChunk = Extract<ChunkData, { type: 'token' }>;

function dispatchToken(data: TokenChunk, callbacks: StreamCallback): void {
  if (!data.part) {
    callbacks.onToken(data.content, data.message_id);
  } else if (data.replace) {
    callbacks.onToken(data.content, data.message_id, data.part, true);
  } else {
    callbacks.onToken(data.content, data.message_id, data.part);
  }
}

function dispatchChunk(data: ChunkData, callbacks: StreamCallback): void {
  if (data.type === 'token') {
    dispatchToken(data, callbacks);
  } else if (data.type === 'draft_discard') {
    callbacks.onDraftDiscard?.();
  } else if (data.type === 'interrupt') {
    callbacks.onInterrupt(data.content);
  } else {
    callbacks.onMessage(data.content);
  }
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Best-effort error message from a non-OK response body (message, then error, then detail). */
async function readHttpErrorMessage(response: Response): Promise<string> {
  const fallback = `HTTP error! status: ${response.status}`;
  try {
    const body = await response.json() as Record<string, unknown>;
    if (nonEmptyString(body?.message)) return body.message;
    if (nonEmptyString(body?.error)) return body.error;
    if (nonEmptyString(body?.detail)) return body.detail;
  } catch {
    // Response body is not JSON or unreadable — keep generic message
  }
  return fallback;
}

async function buildHttpError(response: Response): Promise<Error> {
  if (response.status === 429) {
    const retrySeconds = parseRetryAfterSeconds(response.headers.get('Retry-After'));
    triggerRateLimit(retrySeconds);
  }
  const errorMessage = await readHttpErrorMessage(response);
  const err: Error & { status?: number } = new Error(errorMessage);
  err.status = response.status;
  return err;
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  if (typeof error === 'string') return new Error(error);
  try {
    return new Error(JSON.stringify(error));
  } catch {
    return new Error('Unknown stream error');
  }
}

function buildStreamHeaders(request: StreamRequest): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (request.token) {
    headers['X-Token'] = request.token;
  }
  return headers;
}

function buildStreamBody(request: StreamRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    message: request.resume
      ? request.resumeResponses
      : request.message,
    thread_id: request.threadId || 'default-thread',
    session_id: request.threadId || 'default-session',
    user_id: request.userId,
    stream_tokens: true,
  };
  if (request.resume) body.resume = true;
  if (request.projectId) body.project_id = request.projectId;
  return body;
}

export class StreamingManager {
  private abortController: AbortController | null = null;

  private processor = new SSEProcessor();

  private status: StreamStatus = 'idle';

  private processedChunkIds = new Set<number>();

  private streamError: Error | null = null;

  // Shared by every hook mounted for this thread, including across navigation.
  private resumeInFlight = false;
  private resumeNeedsRefresh = false;
  private resumeGeneration = 0;

  getResumeGeneration(): number {
    return this.resumeGeneration;
  }

  canApplyRefresh(generation: number): boolean {
    return !this.resumeInFlight && generation === this.resumeGeneration;
  }

  beginResume(): void {
    if (this.resumeInFlight) throw new Error('An approval is already being submitted.');
    if (this.resumeNeedsRefresh) throw new Error('Refresh pending approvals before retrying.');
    if (this.status === 'connecting' || this.status === 'streaming') {
      throw new Error('Wait for the current response to finish before approving.');
    }
    this.resumeInFlight = true;
    this.resumeGeneration++;
  }

  endResume(needsRefresh: boolean): void {
    this.resumeInFlight = false;
    this.resumeGeneration++;
    this.resumeNeedsRefresh = needsRefresh;
  }

  approvalsRefreshed(): void {
    this.resumeNeedsRefresh = false;
  }

  private setStatus(next: StreamStatus): void {
    this.status = next;
  }

  private handleEvents(events: SSEEvent[], callbacks: StreamCallback): void {
    for (const event of events) {
      this.handleEvent(event, callbacks);
    }
  }

  private handleEvent(event: SSEEvent, callbacks: StreamCallback): void {
    switch (event.kind) {
      case 'done':
        break;
      case 'error':
        this.streamError = new Error(event.message);
        void callbacks.onError(this.streamError);
        break;
      case 'mcp_status': {
        callbacks.onMcpStatus?.({
          tool: event.data.tool,
          status: event.data.status,
          timestamp: Date.now(),
        });
        break;
      }
      case 'metadata': {
        callbacks.onMetadata?.(event.data);
        break;
      }
      case 'chunk': {
        const { chunk_id: chunkId } = event.data;
        if (this.processedChunkIds.has(chunkId)) {
          break;
        }
        this.processedChunkIds.add(chunkId);
        dispatchChunk(event.data, callbacks);
        break;
      }
    }
  }

  async stream(request: StreamRequest, callbacks: StreamCallback): Promise<void> {
    if (request.resume && (!request.resumeResponses || !Object.keys(request.resumeResponses).length)) {
      throw new Error('An interrupt ID is required to resume an approval.');
    }
    this.cancel();
    this.processor.reset();
    this.processedChunkIds.clear();
    this.streamError = null;

    const controller = new AbortController();
    this.abortController = controller;
    const signal = controller.signal;

    this.setStatus('connecting');
    callbacks.onStatusChange('connecting');

    const streamUrl = request.apiUrl
      ? `${request.apiUrl}/v1/stream`
      : buildAgentApiUrl('/v1/stream');

    const headers = buildStreamHeaders(request);

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
      const body = buildStreamBody(request);

      const response = await fetch(streamUrl, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify(body),
        signal,
      });

      if (!response.ok) {
        throw await buildHttpError(response);
      }

      unmarkChatAsClientCreated(request.threadId);

      reader = response.body?.getReader();
      if (!reader) {
        throw new Error('Failed to get reader from response body');
      }

      this.setStatus('streaming');
      callbacks.onStatusChange('streaming');

      await this.consumeStream(reader, callbacks);
      this.finishStream(callbacks);
    } catch (error: unknown) {
      unmarkChatAsClientCreated(request.threadId);
      await this.handleStreamFailure(toError(error), controller, callbacks);
    } finally {
      reader?.releaseLock?.();
      if (this.abortController === controller) this.abortController = null;
    }
  }

  private async consumeStream(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    callbacks: StreamCallback,
  ): Promise<void> {
    const decoder = new TextDecoder();

    while (true) {
      const { done, value } = await reader.read();
      if (value !== undefined) {
        const chunkText = decoder.decode(value, { stream: true });
        this.handleEvents(this.processor.feed(chunkText), callbacks);
      }
      if (done) {
        break;
      }
    }

    const flushText = decoder.decode();
    if (flushText.length > 0) {
      this.handleEvents(this.processor.feed(flushText), callbacks);
    }
  }

  private finishStream(callbacks: StreamCallback): void {
    if (this.streamError) {
      this.setStatus('error');
      callbacks.onStatusChange('error');
    } else {
      this.setStatus('idle');
      callbacks.onStatusChange('idle');
      callbacks.onDone();
    }
  }

  private async handleStreamFailure(
    err: Error,
    controller: AbortController,
    callbacks: StreamCallback,
  ): Promise<void> {
    if (err.name === 'AbortError') {
      if (this.abortController === controller || this.abortController === null) {
        this.setStatus('cancelled');
        callbacks.onStatusChange('cancelled');
      }
      return;
    }
    this.setStatus('error');
    callbacks.onStatusChange('error');
    await callbacks.onError(err);
  }

  cancel(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.processor.reset();
    this.processedChunkIds.clear();
    this.setStatus('idle');
  }

  getStatus(): StreamStatus {
    return this.status;
  }
}
