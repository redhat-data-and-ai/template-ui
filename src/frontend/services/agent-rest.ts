import { AIMessage, Message } from "@langchain/langgraph-sdk";
import { authenticatedFetch } from "./authenticated-fetch";
import { buildAgentApiUrl } from "../lib/app-paths";
import type { InterruptInfo } from "../types/deep-agent";
import { withMcpAppArguments } from "../types/mcp-apps";
import { splitMessageParts } from "../../server/message-parts";

export interface Thread {
  id: string;
  title?: string;
  messages: Message[];
  updatedAt?: string;
  project_id?: string | null;
  source?: string | null;
  workflow_name?: string | null;
  workflow_status?: string | null;
}

/**
 * When a supervisor agent echoes a sub-agent's response, the stored
 * content array contains both the original structured text block and
 * a raw-string echo that partially repeats it.  After joining the
 * parts into a single string, this function finds and strips the
 * longest repeated region (≥ 80 chars, ≥ 15 % of total length).
 */
function deduplicateEcho(text: string): string {
  const MIN_OVERLAP = 80;
  if (text.length < MIN_OVERLAP * 2) return text;

  for (let i = 0; i < text.length - MIN_OVERLAP; i++) {
    const pattern = text.substring(i, i + MIN_OVERLAP);
    const secondPos = text.indexOf(pattern, i + MIN_OVERLAP);
    if (secondPos === -1) continue;

    let matchEnd = MIN_OVERLAP;
    while (
      i + matchEnd < secondPos &&
      secondPos + matchEnd < text.length &&
      text[i + matchEnd] === text[secondPos + matchEnd]
    ) {
      matchEnd++;
    }

    if (matchEnd < text.length * 0.15) continue;

    return text.substring(0, secondPos) + text.substring(secondPos + matchEnd);
  }
  return text;
}

/**
 * Gemini-style models return content as [{type:"text", text:"..."}] arrays.
 * Normalize to a plain string so the UI can render it directly.
 * When mixed structured + raw-string blocks are detected (supervisor echo
 * pattern), applies deduplication.
 */
function dedupeAnswer(content: unknown, answer: string): string {
  if (!Array.isArray(content)) return answer;
  const hasStructured = content.some((b: any) => b?.type === 'text' && b?.thought !== true);
  const hasRaw = content.some((b: any) => typeof b === 'string');
  return hasStructured && hasRaw ? deduplicateEcho(answer) : answer;
}

function normalizeContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return dedupeAnswer(content, splitMessageParts({ content }).answer);
  const text = content.map((block: unknown) => (
    typeof block === 'string' ? block : splitMessageParts({ content: [block] }).answer
  )).join('');
  return dedupeAnswer(content, text);
}

function normalizeMessages(messages: any[]): Message[] {
  return messages.map((m) => {
    const isAi = String(m?.type ?? '').toLowerCase() === 'ai';
    if (!isAi) {
      return { ...m, content: normalizeContent(m?.content) };
    }
    const { thinking, answer } = splitMessageParts(m);
    const next = { ...m, content: dedupeAnswer(m?.content, answer) } as Message & { thinking?: string };
    if (thinking) next.thinking = thinking;
    return next;
  });
}

function extractMcpAppFromToolMessage(
  message: Message & { mcpApp?: Record<string, unknown>; artifact?: any },
): Record<string, unknown> | undefined {
  const candidates = [
    message.mcpApp,
    message.artifact?.mcp_app,
    message.artifact?.mcpApp,
  ];
  for (const value of candidates) {
    if (value && typeof value === 'object' && typeof (value as any).resourceUri === 'string') {
      return value as Record<string, unknown>;
    }
  }
  return undefined;
}

function combineToolCallandResult(messages: Message[]) {
  const newMessages: Message[] = [];
  messages.forEach((message) => {
    if (message.type !== 'tool') {
      newMessages.push({ ...message });
    } else {
      const toolCallId = message.tool_call_id;
      for (let i = 0; i < newMessages.length; i++) {
        if (newMessages[i].type === 'ai') {
          const aiMsg = newMessages[i] as AIMessage;
          if (Array.isArray(aiMsg.tool_calls) && aiMsg.tool_calls.length > 0 && toolCallId) {
            const idx = aiMsg.tool_calls.findIndex((tc) => tc.id === toolCallId);
            if (idx !== -1) {
              const toolMsg = message as Message & {
                mcpApp?: Record<string, unknown>;
                artifact?: unknown;
              };
              const mcpApp = extractMcpAppFromToolMessage(toolMsg);
              const updated = aiMsg.tool_calls.map((tc, j) => {
                if (j !== idx) return { ...tc };
                const merged: Record<string, unknown> = {
                  ...tc,
                  content: normalizeContent(message.content),
                  status: message.status,
                };
                if (toolMsg.artifact !== undefined) {
                  merged.artifact = toolMsg.artifact;
                }
                const recordedServer = (toolMsg as { additional_kwargs?: { mcp_server?: unknown }; mcp_server?: unknown }).additional_kwargs?.mcp_server
                  ?? (toolMsg as { mcp_server?: unknown }).mcp_server;
                if (typeof recordedServer === 'string' && recordedServer.length > 0) {
                  merged.mcp_server = recordedServer;
                }
                const recordedCitation = (toolMsg as { additional_kwargs?: { citation?: unknown }; citation?: unknown }).additional_kwargs?.citation
                  ?? (toolMsg as { citation?: unknown }).citation;
                if (recordedCitation != null) {
                  merged.citation = recordedCitation;
                }
                if (mcpApp) {
                  merged.mcpApp = withMcpAppArguments(
                    mcpApp,
                    (tc as { args?: Record<string, unknown> }).args,
                  );
                }
                return merged;
              });
              newMessages[i] = { ...aiMsg, tool_calls: updated } as any;
            }
          }
        }
      }
    }
  });
  return newMessages;
}

function getAuthHeaders(includeContentType = true): Record<string, string> {
  const headers: Record<string, string> = {};
  if (includeContentType) {
    headers['Content-Type'] = 'application/json';
  }
  if (window.USER_DATA?.accessToken) {
    headers['X-Token'] = window.USER_DATA.accessToken;
  }
  return headers;
}

/**
 * Lightweight thread listing — returns thread IDs and metadata only.
 * Does NOT fetch full state (which is extremely slow per-thread).
 */
export async function getAllThreadsByUserId(userId: string): Promise<Thread[]> {
  const searchUrl = buildAgentApiUrl('/threads/search');

  let response: Response;
  try {
    response = await authenticatedFetch(searchUrl, {
      method: 'POST',
      headers: getAuthHeaders(),
      body: JSON.stringify({
        metadata: { user_identity: userId },
        limit: 500,
      }),
    });
  } catch {
    return [];
  }

  if (!response.ok) return [];

  let results: unknown;
  try {
    results = await response.json();
  } catch {
    return [];
  }
  if (!Array.isArray(results)) return [];

  return results
    .filter((t: any) => t.thread_id)
    .map((t: any) => ({
      id: t.thread_id,
      title: t.metadata?.thread_name,
      messages: [],
      updatedAt: t.updated_at || t.created_at,
      project_id: t.metadata?.project_id ?? null,
      source: t.metadata?.source ?? null,
      workflow_name: t.metadata?.workflow_name ?? null,
      workflow_status: t.metadata?.workflow_status ?? null,
    }));
}

/**
 * Delete a thread from the backend (LangGraph Platform).
 * Returns true if the deletion succeeded (or thread was already gone).
 */
export async function deleteThread(threadId: string): Promise<boolean> {
  const deleteUrl = buildAgentApiUrl(`/threads/${threadId}`);

  try {
    const resp = await authenticatedFetch(deleteUrl, {
      method: 'DELETE',
      headers: getAuthHeaders(false),
    });
    return resp.ok || resp.status === 404;
  } catch {
    return false;
  }
}

/**
 * Fetch full state for a single thread (lazy, on-demand).
 * Called only when a user navigates into a specific chat.
 */
async function fetchThreadStateRaw(threadId: string, fresh = false): Promise<Record<string, unknown> | null> {
  const stateUrl = buildAgentApiUrl(`/threads/${threadId}/state`);
  try {
    const resp = await authenticatedFetch(stateUrl, {
      headers: { ...getAuthHeaders(), ...(fresh ? { 'Cache-Control': 'no-cache' } : {}) },
    });
    if (!resp.ok) {
      let errorDetail = `Thread state request failed (status: ${resp.status})`;
      try {
        const body = await resp.json() as Record<string, unknown>;
        if (typeof body?.message === 'string' && body.message.length > 0) {
          errorDetail = body.message;
        } else if (typeof body?.error === 'string' && body.error.length > 0) {
          errorDetail = body.error;
        } else if (typeof body?.detail === 'string' && body.detail.length > 0) {
          errorDetail = body.detail;
        }
      }
      catch {
        // Non-JSON error response
      }
      console.warn('[agent-rest] fetchThreadStateRaw error:', errorDetail);
      const err: Error & { status?: number } = new Error(errorDetail);
      err.status = resp.status;
      throw err;
    }
    return await resp.json() as Record<string, unknown>;
  } catch (error) {
    if (error instanceof Error && (error as any).status) {
      throw error;  // Re-throw structured errors from !resp.ok branch
    }
    return null;  // Network errors still return null
  }
}

export async function getThreadStatus(threadId: string): Promise<string | null> {
  try {
    const resp = await authenticatedFetch(buildAgentApiUrl(`/threads/${threadId}`), {
      headers: getAuthHeaders(),
    });
    if (!resp.ok) return null;
    const body = await resp.json() as { status?: unknown };
    return typeof body.status === 'string' ? body.status : null;
  } catch {
    return null;
  }
}

/**
 * A step the agent still counts as running.
 * null means the list was read and nothing is running.
 * undefined means the lookup failed, so the caller must not treat the thread as quiet.
 */
export async function getActiveRun(threadId: string): Promise<{ run_id: string } | null | undefined> {
  try {
    const resp = await authenticatedFetch(buildAgentApiUrl(`/threads/${threadId}/runs?limit=10`), {
      headers: getAuthHeaders(),
    });
    if (!resp.ok) return undefined;
    const runs = await resp.json() as Array<{ run_id?: string; status?: string }>;
    const active = runs.find((run) => run.status === 'pending' || run.status === 'running');
    return active?.run_id ? { run_id: active.run_id } : null;
  } catch {
    return undefined;
  }
}

/** The approval can show up before the thread is saved as paused. Each miss waits longer, up to 4 seconds. */
export async function waitUntilPaused(
  readStatus: () => Promise<string | null>,
  shouldStop: () => boolean = () => false,
  hasActiveRun: () => Promise<boolean | null> = async () => false,
): Promise<boolean> {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (shouldStop()) return false;
    const status = await readStatus();
    const active = await hasActiveRun();
    if ((status === 'interrupted' || status === 'error') && active === false) return true;
    if (attempt < 29) {
      const delay = Math.min(500 * 2 ** attempt, 4000);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return false;
}

export async function getThreadState(threadId: string): Promise<Message[]> {
  const state = await fetchThreadStateRaw(threadId);
  if (!state) return [];
  const msgs = state?.values ? (state.values as Record<string, unknown>)?.messages : undefined;
  if (Array.isArray(msgs) && msgs.length > 0) {
    return combineToolCallandResult(normalizeMessages(msgs));
  }
  return [];
}

/** Collect every pending interrupt, including those in separate parallel tasks. */
export function extractPendingInterrupts(state: Record<string, unknown>): InterruptInfo[] {
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const raw = tasks.flatMap(task => Array.isArray(task?.interrupts) ? task.interrupts : []);
  // Some servers expose interrupts only at the top level.
  if (!raw.length && Array.isArray(state.interrupts)) raw.push(...state.interrupts);
  const seen = new Set<string>();
  return raw.flatMap(item => {
    if (!item || typeof item !== 'object') return [];
    const id = typeof item.id === 'string' ? item.id : undefined;
    if (id && seen.has(id)) return [];
    if (id) seen.add(id);
    return [{ ...(id ? { id } : {}), value: item.value, resumable: item.resumable !== false }];
  });
}

export async function getThreadPendingInterrupt(threadId: string): Promise<InterruptInfo | null> {
  const state = await fetchThreadStateRaw(threadId);
  return state ? extractPendingInterrupts(state)[0] ?? null : null;
}

export async function getThreadStateAndInterrupt(
  threadId: string,
): Promise<{ messages: Message[]; interrupt: InterruptInfo | null; interrupts: InterruptInfo[] }> {
  const state = await fetchThreadStateRaw(threadId, true);
  // Do not interpret an unreachable server as an empty, successfully reconciled checkpoint.
  if (!state) throw new Error('Unable to refresh thread state. Retry when the agent is available.');
  const msgs = state.values ? (state.values as Record<string, unknown>).messages : undefined;
  const messages = Array.isArray(msgs) && msgs.length > 0
    ? combineToolCallandResult(normalizeMessages(msgs)) : [];
  const interrupts = extractPendingInterrupts(state);
  return { messages, interrupt: interrupts[0] ?? null, interrupts };
}
