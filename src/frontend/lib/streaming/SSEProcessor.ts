import type { Message } from '@langchain/langgraph-sdk';
import type { HITLInterruptValue } from '@/types/deep-agent';

export type SSEChunk =
  | { type: 'token'; content: string; chunk_id: number; message_id?: string; part?: 'thinking' | 'text'; replace?: boolean; subagent_tool_call_id?: string }
  | { type: 'draft_discard'; chunk_id: number }
  | { type: 'message'; content: Message; chunk_id: number; subagent_tool_call_id?: string }
  | { type: 'interrupt'; content: { id?: string; value: HITLInterruptValue | string; resumable: boolean }; chunk_id: number };

export type McpStatusData = {
  tool: string;
  status: string;
};

export type SSEMetadataPayload = {
  run_id: string;
  trace_id: string;
  thread_id: string;
};

export type SSEEvent =
  | { kind: 'chunk'; data: SSEChunk }
  | { kind: 'mcp_status'; data: McpStatusData }
  | { kind: 'metadata'; data: SSEMetadataPayload }
  | { kind: 'done' }
  | { kind: 'error'; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function subagentToolCallId(parsed: Record<string, unknown>): string | undefined {
  return typeof parsed.subagent_tool_call_id === 'string' && parsed.subagent_tool_call_id
    ? parsed.subagent_tool_call_id
    : undefined;
}

/** Parse `data:` payload into an SSEChunk or null if invalid. */
function parseSSEChunkPayload(parsed: unknown): SSEChunk | null {
  if (!isRecord(parsed)) return null;
  const type = parsed.type;
  if (type === 'draft_discard') {
    const chunkId = parsed.chunk_id;
    if (typeof chunkId === 'number' && Number.isFinite(chunkId)) {
      return { type: 'draft_discard', chunk_id: chunkId };
    }
    return null;
  }
  if (type !== 'token' && type !== 'message' && type !== 'interrupt') return null;
  const chunkIdRaw = parsed.chunk_id;
  if (typeof chunkIdRaw !== 'number' || !Number.isFinite(chunkIdRaw)) {
    return null;
  }
  const contentUnknown = parsed.content;

  if (type === 'token') {
    if (typeof contentUnknown !== 'string') return null;
    const msgId = typeof parsed.message_id === 'string' ? parsed.message_id : undefined;
    const part = parsed.part === 'thinking' || parsed.part === 'text' ? parsed.part : undefined;
    const replace = parsed.replace === true ? true : undefined;
    const toolCallId = subagentToolCallId(parsed);
    return {
      type: 'token',
      content: contentUnknown,
      chunk_id: chunkIdRaw,
      message_id: msgId,
      part, replace,
      ...(toolCallId ? { subagent_tool_call_id: toolCallId } : {}),
    };
  }

  if (type === 'interrupt') {
    if (!isRecord(contentUnknown)) return null;
    let rawValue: unknown = contentUnknown.value;
    if (typeof rawValue === 'string') {
      try {
        rawValue = JSON.parse(rawValue);
      } catch {
        // non-JSON plain-text interrupt value — preserve as string
      }
    }
    return {
      type: 'interrupt',
      content: {
        ...(typeof contentUnknown.id === 'string' ? { id: contentUnknown.id } : {}),
        value: (isRecord(rawValue) || typeof rawValue === 'string' ? rawValue : {}) as HITLInterruptValue | string,
        resumable: contentUnknown.resumable === true,
      },
      chunk_id: chunkIdRaw,
    };
  }

  if (typeof contentUnknown !== 'object' || contentUnknown === null) {
    return null;
  }

  const toolCallId = subagentToolCallId(parsed);
  return {
    type: 'message',
    content: contentUnknown as Message,
    chunk_id: chunkIdRaw,
    ...(toolCallId ? { subagent_tool_call_id: toolCallId } : {}),
  };
}

/**
 * Extract concatenated `data:` field from one SSE event block (between blank lines).
 */
function extractDataPayload(block: string): string | null {
  const lines = block.split('\n');
  const parts: string[] = [];
  for (const line of lines) {
    if (line.startsWith(':')) continue;
    const trimmedEnd = line.trimEnd();
    if (trimmedEnd === '') continue;
    if (!trimmedEnd.startsWith('data:')) continue;
    const payload = trimmedEnd.slice('data:'.length);
    parts.push(payload.startsWith(' ') ? payload.slice(1) : payload);
  }
  if (parts.length === 0) return null;
  return parts.join('\n');
}

/** First `event:` line in an SSE block, if any. */
function extractEventType(block: string): string | null {
  for (const line of block.split('\n')) {
    if (line.startsWith(':')) continue;
    const trimmed = line.trim();
    if (trimmed.startsWith('event:')) {
      return trimmed.slice('event:'.length).trim();
    }
  }
  return null;
}

function parseMcpStatusPayload(parsed: unknown, eventType: string | null): McpStatusData | null {
  if (!isRecord(parsed)) return null;
  const isMcp = eventType === 'mcp_status' || parsed.type === 'mcp_status';
  if (!isMcp) return null;
  const tool = typeof parsed.tool === 'string' ? parsed.tool : 'unknown';
  const status = typeof parsed.status === 'string' ? parsed.status : 'unknown';
  return { tool, status };
}

function parseMetadataPayload(parsed: unknown): SSEMetadataPayload | null {
  if (!isRecord(parsed) || parsed.type !== 'metadata') return null;
  const content = parsed.content;
  if (!isRecord(content)) return null;
  const run_id = typeof content.run_id === 'string' ? content.run_id : '';
  const trace_id = typeof content.trace_id === 'string' ? content.trace_id : '';
  const thread_id = typeof content.thread_id === 'string' ? content.thread_id : '';
  if (!run_id || !trace_id || !thread_id) return null;
  return { run_id, trace_id, thread_id };
}

export class SSEProcessor {
  private buffer = '';

  /**
   * Feed decoded text from a ReadableStream chunk; returns all complete SSE events parsed so far.
   */
  feed(text: string): SSEEvent[] {
    this.buffer += text;
    const events: SSEEvent[] = [];
    const segments = this.buffer.split('\n\n');
    this.buffer = segments.pop() ?? '';

    for (const segment of segments) {
      const trimmed = segment.trim();
      if (trimmed === '') continue;

      const dataPayload = extractDataPayload(trimmed);
      if (dataPayload === null) continue;

      const normalized = dataPayload.trim();
      if (normalized === '[DONE]' || normalized === 'DONE') {
        events.push({ kind: 'done' });
        continue;
      }

      const sseEventName = extractEventType(trimmed);

      let parsed: unknown;
      try {
        parsed = JSON.parse(normalized) as unknown;
      } catch {
        events.push({
          kind: 'error',
          message: 'Malformed SSE chunk: invalid JSON',
        });
        continue;
      }

      const mcpStatus = parseMcpStatusPayload(parsed, sseEventName);
      if (mcpStatus) {
        events.push({ kind: 'mcp_status', data: mcpStatus });
        continue;
      }

      const metadata = parseMetadataPayload(parsed);
      if (metadata) {
        events.push({ kind: 'metadata', data: metadata });
        continue;
      }

      if (isRecord(parsed) && parsed.type === 'error') {
        const errMsg = typeof parsed.message === 'string' ? parsed.message : 'Agent stream error';
        events.push({ kind: 'error', message: errMsg });
        continue;
      }

      const chunk = parseSSEChunkPayload(parsed);
      if (chunk === null) {
        events.push({
          kind: 'error',
          message: 'Malformed SSE chunk: invalid message shape',
        });
        continue;
      }

      events.push({ kind: 'chunk', data: chunk });
    }

    return events;
  }

  reset(): void {
    this.buffer = '';
  }
}
