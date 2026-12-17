/**
 * Browser client for MCP Apps host proxy APIs.
 *
 * Calls go UI BFF → template-agent (never directly to MCP servers), so SSO /
 * OAuth tokens stay server-side. Safe for multi-pod: each call is request-scoped.
 */

import { authenticatedFetch, notifySessionExpired, parseRetryAfterSeconds } from './authenticated-fetch';
import { buildAgentApiUrl } from '../lib/app-paths';

/** The document server asked the user to sign in. The picture was not requested. */
export class McpAuthorizationRequired extends Error {
  readonly mcpName: string;

  constructor(mcpName: string) {
    super('authorization_required');
    this.name = 'McpAuthorizationRequired';
    this.mcpName = mcpName;
  }
}

function authorizationRequired(text: string): McpAuthorizationRequired | null {
  try {
    const body = JSON.parse(text) as { error?: unknown; mcp_name?: unknown };
    if (body.error !== 'authorization_required' || typeof body.mcp_name !== 'string' || body.mcp_name.length === 0) {
      return null;
    }
    return new McpAuthorizationRequired(body.mcp_name);
  } catch {
    return null;
  }
}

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
const MAX_COOLDOWN_SECONDS = 60;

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

  const request = (async (): Promise<T> => {
    const response = await authenticatedFetch(buildAgentApiUrl(path), {
      method: 'POST',
      body: requestBody,
      handleRateLimit: false,
      handleAuth: false,
    });
    if (response.status === 429 || response.status === 503) {
      const seconds = Math.min(
        parseRetryAfterSeconds(response.headers.get('Retry-After')),
        MAX_COOLDOWN_SECONDS,
      );
      const now = Date.now();
      const deadline = Math.max(now + seconds * 1000, cooldowns.get(server) ?? 0);
      cooldowns.set(server, deadline);
      const remaining = Math.ceil((deadline - now) / 1000);
      throw new Error(`MCP server is busy. Try again in ${remaining}s.`);
    }
    if (!response.ok) {
      const text = await response.text();
      if (response.status === 401) {
        const required = authorizationRequired(text);
        if (required) throw required;
        notifySessionExpired();
      }
      throw new Error(text || `${operation} failed (${response.status})`);
    }
    return (await response.json()) as T;
  })();

  if (!isRead) {
    try {
      return await request;
    } finally {
      pendingReads.delete(server);
    }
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
