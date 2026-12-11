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
  requestedSubagents?: string[];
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
  onToken: (content: string, messageId?: string, part?: 'thinking' | 'text', subagentToolCallId?: string, replace?: boolean) => void;
  onDraftDiscard?: () => void;
  onMessage: (message: Message, subagentToolCallId?: string) => void;
  onInterrupt: (interrupt: InterruptPayload) => void;
  onError: (error: Error) => void | Promise<void>;
  onStatusChange: (status: StreamStatus) => void;
  onDone: () => void;
  onMcpStatus?: (event: McpStreamStatusEvent) => void;
  onMetadata?: (data: StreamMetadataPayload) => void;
};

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

  // The reply that currently owns this manager. An older reply's abort must not
  // mark a newer one cancelled.
  private streamOwner = 0;

  getResumeGeneration(): number {
    return this.resumeGeneration;
  }

  canApplyRefresh(generation: number): boolean {
    return !this.resumeInFlight && generation === this.resumeGeneration;
  }

  beginResume(): void {
    if (this.resumeInFlight) throw new Error('An approval is already being submitted.');
    if (this.resumeNeedsRefresh) throw new Error('Refresh pending approvals before retrying.');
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

  private claimStream(): number {
    this.streamOwner += 1;
    return this.streamOwner;
  }

  private abortIsCurrent(owner: number): boolean {
    return this.streamOwner === owner;
  }

  private handleEvents(events: SSEEvent[], callbacks: StreamCallback): void {
    for (const event of events) {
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

          if (event.data.type === 'token') {
            const toolCallId = event.data.subagent_tool_call_id;
            if (toolCallId) {
              callbacks.onToken(event.data.content, event.data.message_id, event.data.part, toolCallId, event.data.replace === true);
            } else if (event.data.part) {
              callbacks.onToken(event.data.content, event.data.message_id, event.data.part, undefined, event.data.replace === true);
            } else {
              callbacks.onToken(event.data.content, event.data.message_id);
            }
          } else if (event.data.type === 'draft_discard') {
            callbacks.onDraftDiscard?.();
          } else if (event.data.type === 'interrupt') {
            callbacks.onInterrupt(event.data.content);
          } else if (event.data.subagent_tool_call_id) {
            callbacks.onMessage(event.data.content, event.data.subagent_tool_call_id);
          } else {
            callbacks.onMessage(event.data.content);
          }
          break;
        }
      }
    }
  }

  async stream(request: StreamRequest, callbacks: StreamCallback): Promise<void> {
    if (request.resume && (!request.resumeResponses || !Object.keys(request.resumeResponses).length)) {
      throw new Error('An interrupt ID is required to resume an approval.');
    }
    const mine = this.claimStream();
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

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (request.token) {
      headers['X-Token'] = request.token;
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

    try {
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
      if (!request.resume && request.requestedSubagents && request.requestedSubagents.length > 0) {
        body.requested_subagents = request.requestedSubagents;
      }
      if (request.projectId) body.project_id = request.projectId;

      const response = await fetch(streamUrl, {
        method: 'POST',
        headers,
        credentials: 'include',
        body: JSON.stringify(body),
        signal,
      });

      if (!response.ok) {
        if (response.status === 429) {
          const retrySeconds = parseRetryAfterSeconds(response.headers.get('Retry-After'));
          triggerRateLimit(retrySeconds);
        }
        let errorMessage = `HTTP error! status: ${response.status}`;
        try {
          const body = await response.json() as Record<string, unknown>;
          if (typeof body?.message === 'string' && body.message.length > 0) {
            errorMessage = body.message;
          } else if (typeof body?.error === 'string' && body.error.length > 0) {
            errorMessage = body.error;
          } else if (typeof body?.detail === 'string' && body.detail.length > 0) {
            errorMessage = body.detail;
          }
        } catch {
          // Response body is not JSON or unreadable — keep generic message
        }
        const err: Error & { status?: number } = new Error(errorMessage);
        err.status = response.status;
        throw err;
      }

      unmarkChatAsClientCreated(request.threadId);

      reader = response.body?.getReader();
      if (!reader) {
        throw new Error('Failed to get reader from response body');
      }

      this.setStatus('streaming');
      callbacks.onStatusChange('streaming');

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

      if (this.streamError) {
        this.setStatus('error');
        callbacks.onStatusChange('error');
      } else {
        this.setStatus('idle');
        callbacks.onStatusChange('idle');
        callbacks.onDone();
      }
    } catch (error: unknown) {
      unmarkChatAsClientCreated(request.threadId);

      let err: Error;
      if (error instanceof Error) {
        err = error;
      } else if (typeof error === 'string') {
        err = new Error(error);
      } else {
        try {
          err = new Error(JSON.stringify(error));
        } catch {
          err = new Error('Unknown stream error');
        }
      }

      if (err.name === 'AbortError') {
        if (this.abortIsCurrent(mine)) {
          this.setStatus('cancelled');
          callbacks.onStatusChange('cancelled');
        }
      } else {
        this.setStatus('error');
        callbacks.onStatusChange('error');
        await callbacks.onError(err);
      }
    } finally {
      reader?.releaseLock?.();
      if (this.abortController === controller) this.abortController = null;
    }
  }

  async attach(threadId: string, runId: string, callbacks: StreamCallback): Promise<void> {
    const mine = this.claimStream();
    this.cancel();
    this.processor.reset();
    this.processedChunkIds.clear();
    this.streamError = null;
    const controller = new AbortController();
    this.abortController = controller;
    const signal = controller.signal;
    this.setStatus('connecting');
    callbacks.onStatusChange('connecting');

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await fetch(buildAgentApiUrl(`/v1/stream/${threadId}/${runId}`), {
        method: 'GET',
        credentials: 'include',
        signal,
      });
      if (!response.ok) {
        const err: Error & { status?: number } = new Error(`HTTP error! status: ${response.status}`);
        err.status = response.status;
        throw err;
      }
      reader = response.body?.getReader();
      if (!reader) throw new Error('Failed to get reader from response body');
      this.setStatus('streaming');
      callbacks.onStatusChange('streaming');
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (value !== undefined) {
          this.handleEvents(this.processor.feed(decoder.decode(value, { stream: true })), callbacks);
        }
        if (done) break;
      }
      const flushText = decoder.decode();
      if (flushText.length > 0) this.handleEvents(this.processor.feed(flushText), callbacks);
      if (this.streamError) {
        this.setStatus('error');
        callbacks.onStatusChange('error');
      } else {
        this.setStatus('idle');
        callbacks.onStatusChange('idle');
        callbacks.onDone();
      }
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error('Unknown stream error');
      if (err.name === 'AbortError') {
        if (this.abortIsCurrent(mine)) {
          this.setStatus('cancelled');
          callbacks.onStatusChange('cancelled');
        }
      } else {
        this.setStatus('error');
        callbacks.onStatusChange('error');
        await callbacks.onError(err);
      }
    } finally {
      reader?.releaseLock?.();
      if (this.abortController === controller) this.abortController = null;
    }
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
