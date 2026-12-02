/**
 * Browser client for MCP Apps host proxy APIs.
 *
 * Calls go UI BFF → template-agent (never directly to MCP servers), so SSO /
 * OAuth tokens stay server-side. Safe for multi-pod: each call is request-scoped.
 */

import { authenticatedFetch, parseRetryAfterSeconds } from './authenticated-fetch';
import { buildAgentApiUrl } from '../lib/app-paths';

export interface McpAppsCallToolResult {
  content?: Array<Record<string, unknown>>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  [key: string]: unknown;
}

export interface McpAppsResourceReadResult {
  contents?: Array<{
    uri?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    _meta?: { ui?: Record<string, unknown> };
    [key: string]: unknown;
  }>;
  [key: string]: unknown;
}

export interface McpAppsResourceListResult {
  resources?: Array<Record<string, unknown>>;
  nextCursor?: string;
  [key: string]: unknown;
}

export interface McpAppsResourceTemplatesListResult {
  resourceTemplates?: Array<Record<string, unknown>>;
  nextCursor?: string;
  [key: string]: unknown;
}

export interface McpAppsToolsListResult {
  tools?: Array<{
    name?: string;
    inputSchema?: Record<string, unknown>;
    [key: string]: unknown;
  }>;
  nextCursor?: string;
  [key: string]: unknown;
}

const pendingReads = new Map<string, Map<string, Promise<unknown>>>();
const cooldowns = new Map<string, number>();

async function postMcpAppsJson<T>(
  server: string,
  operation: 'resources/list' | 'resources/templates/list' | 'resources/read' | 'tools/list' | 'tools/call',
  body: Record<string, unknown>,
): Promise<T> {
  const requestBody = JSON.stringify(body);
  const path = `/mcp/${encodeURIComponent(server)}/${operation}`;
  const key = JSON.stringify([operation, requestBody]);
  const isRead = operation !== 'tools/call';
  const serverReads = pendingReads.get(server);
  const pending = isRead ? serverReads?.get(key) : undefined;
  if (pending) return pending as Promise<T>;

  const retryAt = cooldowns.get(server);
  if (retryAt !== undefined) {
    const remaining = Math.ceil((retryAt - Date.now()) / 1000);
    if (remaining > 0) throw new Error(`MCP server is busy. Try again in ${remaining}s.`);
    cooldowns.delete(server);
  }

  const backOff = (milliseconds: number) => {
    const deadline = Date.now() + milliseconds;
    cooldowns.set(server, Math.max(deadline, cooldowns.get(server) ?? 0));
  };
  const request = (async (): Promise<T> => {
    let response: Response;
    try {
      response = await authenticatedFetch(buildAgentApiUrl(path), {
        method: 'POST',
        body: requestBody,
      });
    } catch (err) {
      // authenticatedFetch handles HTTP 429 and exposes its retry delay.
      const retryMs = (err as { retryAfterMs?: unknown } | null)?.retryAfterMs;
      if (typeof retryMs === 'number') backOff(retryMs);
      throw err;
    }
    if (response.status === 503) {
      backOff(parseRetryAfterSeconds(response.headers.get('Retry-After')) * 1000);
    }
    if (!response.ok) {
      const text = await response.text();
      throw new Error(text || `${operation} failed (${response.status})`);
    }
    return (await response.json()) as T;
  })();

  if (!isRead) {
    const result = await request;
    // Future reads must observe any changes made by this tool call.
    pendingReads.delete(server);
    return result;
  }

  const reads = serverReads ?? new Map<string, Promise<unknown>>();
  reads.set(key, request);
  pendingReads.set(server, reads);
  try {
    return await request;
  } finally {
    reads.delete(key);
    if (reads.size === 0 && pendingReads.get(server) === reads) {
      pendingReads.delete(server);
    }
  }
}

/**
 * Proxy ``resources/list`` via the agent (View → Host → Server).
 */
export async function listMcpAppResources(
  mcpName: string,
  cursor?: string,
): Promise<McpAppsResourceListResult> {
  return postMcpAppsJson(
    mcpName, 'resources/list',
    cursor !== undefined ? { cursor } : {},
  );
}

/**
 * Proxy ``resources/templates/list`` via the agent (View → Host → Server).
 */
export async function listMcpAppResourceTemplates(
  mcpName: string,
  cursor?: string,
): Promise<McpAppsResourceTemplatesListResult> {
  return postMcpAppsJson(
    mcpName, 'resources/templates/list',
    cursor !== undefined ? { cursor } : {},
  );
}

/**
 * Proxy ``resources/read`` for any server resource URI via the agent.
 */
export async function readMcpAppResource(
  mcpName: string,
  uri: string,
): Promise<McpAppsResourceReadResult> {
  if (!uri || typeof uri !== 'string') {
    throw new Error('uri is required');
  }
  return postMcpAppsJson(mcpName, 'resources/read', { uri });
}

/**
 * Proxy ``tools/list`` via the agent (host toolInfo / inputSchema).
 */
export async function listMcpAppTools(
  mcpName: string,
  cursor?: string,
): Promise<McpAppsToolsListResult> {
  return postMcpAppsJson(
    mcpName, 'tools/list',
    cursor !== undefined ? { cursor } : {},
  );
}

/**
 * Proxy app-initiated ``tools/call`` via the agent (visibility enforced server-side).
 */
export async function callMcpAppTool(
  mcpName: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<McpAppsCallToolResult> {
  return postMcpAppsJson(
    mcpName, 'tools/call',
    { name, arguments: args },
  );
}
