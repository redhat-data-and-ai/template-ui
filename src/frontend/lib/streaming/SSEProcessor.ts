import type { Message } from '@langchain/langgraph-sdk';
import type { HITLInterruptValue } from '@/types/deep-agent';

export type SSEChunk =
  | { type: 'token'; content: string; chunk_id: number; message_id?: string; part?: 'thinking' | 'text'; replace?: boolean }
  | { type: 'draft_discard'; chunk_id: number }
  | { type: 'message'; content: Message; chunk_id: number }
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

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseTokenChunk(parsed: Record<string, unknown>, chunkId: number): SSEChunk | null {
  const contentUnknown = parsed.content;
  if (typeof contentUnknown !== 'string') return null;
  const msgId = typeof parsed.message_id === 'string' ? parsed.message_id : undefined;
  const part = parsed.part === 'thinking' || parsed.part === 'text' ? parsed.part : undefined;
  const replace = parsed.replace === true ? true : undefined;
  return { type: 'token', content: contentUnknown, chunk_id: chunkId, message_id: msgId, part, replace };
}

/** Interrupt values may arrive JSON-encoded; non-JSON plain text is preserved as a string. */
function decodeInterruptValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    // non-JSON plain-text interrupt value — preserve as string
    return value;
  }
}

function parseInterruptChunk(contentUnknown: unknown, chunkId: number): SSEChunk | null {
  if (!isRecord(contentUnknown)) return null;
  const rawValue = decodeInterruptValue(contentUnknown.value);
  return {
    type: 'interrupt',
    content: {
      ...(typeof contentUnknown.id === 'string' ? { id: contentUnknown.id } : {}),
      value: (isRecord(rawValue) || typeof rawValue === 'string' ? rawValue : {}) as HITLInterruptValue | string,
      resumable: contentUnknown.resumable === true,
    },
    chunk_id: chunkId,
  };
}

function parseMessageChunk(contentUnknown: unknown, chunkId: number): SSEChunk | null {
  if (typeof contentUnknown !== 'object' || contentUnknown === null) {
    return null;
  }
  return {
    type: 'message',
    content: contentUnknown as Message,
    chunk_id: chunkId,
  };
}

/** Parse `data:` payload into an SSEChunk or null if invalid. */
function parseSSEChunkPayload(parsed: unknown): SSEChunk | null {
  if (!isRecord(parsed)) return null;
  const type = parsed.type;
  const chunkId = parsed.chunk_id;
  if (type === 'draft_discard') {
    return isFiniteNumber(chunkId) ? { type: 'draft_discard', chunk_id: chunkId } : null;
  }
  if (type !== 'token' && type !== 'message' && type !== 'interrupt') return null;
  if (!isFiniteNumber(chunkId)) return null;

  if (type === 'token') return parseTokenChunk(parsed, chunkId);
  if (type === 'interrupt') return parseInterruptChunk(parsed.content, chunkId);
  return parseMessageChunk(parsed.content, chunkId);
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

/** Parse one SSE event block (text between blank lines) into an SSEEvent, or null to skip it. */
function parseSegment(segment: string): SSEEvent | null {
  const trimmed = segment.trim();
  if (trimmed === '') return null;

  const dataPayload = extractDataPayload(trimmed);
  if (dataPayload === null) return null;

  const normalized = dataPayload.trim();
  if (normalized === '[DONE]' || normalized === 'DONE') {
    return { kind: 'done' };
  }

  const sseEventName = extractEventType(trimmed);

  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized) as unknown;
  } catch {
    return {
      kind: 'error',
      message: 'Malformed SSE chunk: invalid JSON',
    };
  }

  return parseJsonEvent(parsed, sseEventName);
}

function parseJsonEvent(parsed: unknown, sseEventName: string | null): SSEEvent {
  const mcpStatus = parseMcpStatusPayload(parsed, sseEventName);
  if (mcpStatus) return { kind: 'mcp_status', data: mcpStatus };

  const metadata = parseMetadataPayload(parsed);
  if (metadata) return { kind: 'metadata', data: metadata };

  if (isRecord(parsed) && parsed.type === 'error') {
    const errMsg = typeof parsed.message === 'string' ? parsed.message : 'Agent stream error';
    return { kind: 'error', message: errMsg };
  }

  const chunk = parseSSEChunkPayload(parsed);
  if (chunk === null) {
    return {
      kind: 'error',
      message: 'Malformed SSE chunk: invalid message shape',
    };
  }

  return { kind: 'chunk', data: chunk };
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
      const event = parseSegment(segment);
      if (event) events.push(event);
    }

    return events;
  }

  reset(): void {
    this.buffer = '';
  }
}
