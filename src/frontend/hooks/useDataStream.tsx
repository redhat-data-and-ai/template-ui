import { useCallback, useState, useRef, useEffect } from "react";
import type { AIMessage, Message } from "@langchain/langgraph-sdk";
import { useRefreshableToken } from "./useRefreshableToken";
import { chatStorage } from "@/services/chatStorage";
import { buildAgentApiUrl } from "../lib/app-paths";
import { randomIdSuffix } from '@/lib/random-id';

export interface ToolCall {
  name: string;
  args: Record<string, any>;
  id: string;
}

export interface StreamEvent {
  id: string;
  type: 'tool_call' | 'tool_result' | 'token' | 'error';
  content?: string | Message;
  timestamp: string;
  chunk_id?: number;
  tool_calls?: ToolCall[];
}

interface AgentSteamChunk {
  type: 'token' | 'message';
  content: string | Message;
  chunk_id: number;
}

type SetMessages = (update: (prev: Message[]) => Message[]) => void;

interface ChunkContext {
  processedChunkIds: Set<number>;
  isStreamingTokensRef: { current: boolean };
  setMessages: SetMessages;
}

/** Strip the SSE `data: ` prefix; returns null for blank frames. */
function extractFramePayload(line: string): string | null {
  const trimmedLine = line.trim();
  if (!trimmedLine) return null;
  return trimmedLine.startsWith('data: ') ? trimmedLine.slice(6) : trimmedLine;
}

function mergeToolResultIntoMessages(prev: Message[], content: Message): Message[] {
  const toolCallId = (content as { tool_call_id?: string }).tool_call_id;
  if (!toolCallId) return [...prev];

  return prev.map((message) => {
    if (message.type !== 'ai' || !Array.isArray(message?.tool_calls) || message.tool_calls.length === 0) {
      return message;
    }
    const idx = message.tool_calls.findIndex((tc) => tc.id === toolCallId);
    if (idx === -1) return message;

    const updatedCalls = message.tool_calls.map((tc, j) =>
      j === idx ? { ...tc, content: content.content } : tc,
    );
    return { ...message, tool_calls: updatedCalls };
  });
}

function appendTokenToLastMessage(prev: Message[], content: string): Message[] {
  const last = prev[prev.length - 1];
  if (!last || last.type !== 'ai') return prev;
  const updated = { ...last, content: ((last.content as string) || '') + content };
  return [...prev.slice(0, -1), updated];
}

function handleCustomMessage(content: Message, ctx: ChunkContext): void {
  ctx.isStreamingTokensRef.current = false;
  const toolCallStart = content.type === 'ai' && Array.isArray(content?.tool_calls) && content?.tool_calls?.length > 0;
  const toolCallResult = content.type === 'tool';

  if (toolCallStart) {
    ctx.setMessages(prev => [...prev, content]);
  } else if (toolCallResult) {
    ctx.setMessages(prev => mergeToolResultIntoMessages(prev, content));
  }
}

function handleStreamingToken(content: string, ctx: ChunkContext): void {
  if (ctx.isStreamingTokensRef.current) {
    ctx.setMessages(prev => appendTokenToLastMessage(prev, content));
    return;
  }
  const message: AIMessage = {
    type: "ai",
    content: content,
    tool_calls: [],
    id: `${Date.now()}-${randomIdSuffix()}`,
  };
  ctx.setMessages(prev => [...prev, message]);
  ctx.isStreamingTokensRef.current = true;
}

function handleParsedChunk(parsedResult: AgentSteamChunk, ctx: ChunkContext): void {
  const { type, content, chunk_id, } = parsedResult;

  if (chunk_id != null && ctx.processedChunkIds.has(chunk_id)) {
    return;
  }

  if (chunk_id != null) {
    ctx.processedChunkIds.add(chunk_id);
  }

  const isStreamingTokens = type === "token" && typeof content === 'string';

  const isSomeCustomAIMessage = type === 'message' && typeof content === 'object' && content.type !== "human";

  if (isSomeCustomAIMessage) {
    handleCustomMessage(content, ctx);
  } else if (isStreamingTokens) {
    handleStreamingToken(content, ctx);
  }
}

/** Process complete SSE frames; returns true once the DONE sentinel is seen. */
function processStreamLines(lines: string[], ctx: ChunkContext): boolean {
  for (const line of lines) {
    const jsonData = extractFramePayload(line);
    if (jsonData === null) continue;

    if (jsonData === '[DONE]' || jsonData === 'DONE') {
      return true;
    }

    try {
      handleParsedChunk(JSON.parse(jsonData) as AgentSteamChunk, ctx);
    } catch (parseError) {
      console.warn("Failed to parse JSON chunk:", jsonData, parseError);
    }
  }
  return false;
}

export function useDataStream({
  apiUrl,
  threadId,
  onError,
}: {
  apiUrl: string;
  threadId: string;
  onError: (error: Error) => void;
}) {
  const [messages, setMessages] = useState<Message[]>(() => {
    try {
      const chat = chatStorage.loadChats().find(chat => chat.id === threadId);
      return chat?.messages || [];
    } catch (error) {
      console.error("Error loading messages:", error);
      return [];
    }
  });

  const [streamEvents, setStreamEvents] = useState<StreamEvent[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const processedChunkIdsRef = useRef<Set<number>>(new Set());
  const isStreamingTokensRef = useRef<boolean>(false);

  const { token: refreshableToken } = useRefreshableToken();

  useEffect(() => {
    chatStorage.saveChatByThreadId(threadId, messages);
  }, [messages, threadId]);

  useEffect(() => {
    const abortController = new AbortController();

    return () => {
      abortController.abort();
    };
  }, [apiUrl, threadId, refreshableToken]);

  const submit = useCallback(async ({
    messages,
  }: {
    messages: Message[];
  }) => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    abortControllerRef.current = new AbortController();

    processedChunkIdsRef.current.clear();
    isStreamingTokensRef.current = false;

    setIsLoading(true);
    setMessages(messages);
    chatStorage.saveChatByThreadId(threadId, messages);
    setStreamEvents([]);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      
      if (refreshableToken) {
        headers["X-Token"] = refreshableToken;
      }

      const streamUrl = apiUrl
        ? `${apiUrl}/v1/stream`
        : buildAgentApiUrl('/v1/stream');

      const response = await fetch(streamUrl, {
        method: "POST",
        headers,
        credentials: "include",
        body: JSON.stringify({
          message: messages[messages.length - 1].content,
          thread_id: threadId || "default-thread",
          session_id: threadId || "default-session",
          user_id: window.USER_DATA.preferred_username,
          stream_tokens: true,
        }),
        signal: abortControllerRef.current.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error("Failed to get reader from response body");
      }

      const decoder = new TextDecoder();
      const chunkCtx: ChunkContext = {
        processedChunkIds: processedChunkIdsRef.current,
        isStreamingTokensRef,
        setMessages,
      };
      let buffer = "";
      let streamDone = false;

      while (!streamDone) {
        const { done, value } = await reader.read();

        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split('\n\n');

        buffer = lines.pop() || '';

        streamDone = processStreamLines(lines, chunkCtx);
      }

    } catch (error: unknown) {
      if (error instanceof Error) {
        if (error.name !== 'AbortError') {
          console.error("Streaming error:", error);
          onError(error);
        }
      }
    } finally {
      setIsLoading(false);
      abortControllerRef.current = null;
    }
  }, [apiUrl, onError, refreshableToken, threadId]);

  const stop = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setIsLoading(false);
  }, []);

  return { messages, streamEvents, isLoading, submit, stop, setMessages };
}