import { citationImagesFromContent, type CitationImage } from "../../server/citation-images";
import { fetchAgentStructure } from "../services/agent-structure";
import { listMcpAppTools, McpAuthorizationRequired } from "../services/mcp-apps-api";

const IMAGE_TOOL = "get_citation_image";
const DOCUMENT_TOOL = "get_processed_document";

type DocumentTools = {
  server: string;
  imageTool: string | null;
  documentTool: string | null;
};

let resolvedTools: Promise<DocumentTools | null> | null = null;
let chatServers: readonly string[] = [];

function matchesTool(name: string, tool: string): boolean {
  return name === tool || name.endsWith(tool);
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function isChunkSearch(name: unknown): boolean {
  return typeof name === "string" && name.endsWith("get_chunks_for_embeddings");
}

/** Servers recorded on the chunk-search results that produced these citations. */
export function serversFromMessages(messages: readonly unknown[]): string[] {
  const servers: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string" || value.length === 0 || seen.has(value)) return;
    seen.add(value);
    servers.push(value);
  };
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const record = message as {
      name?: unknown;
      mcp_server?: unknown;
      additional_kwargs?: { mcp_server?: unknown };
      tool_calls?: unknown;
    };
    if (isChunkSearch(record.name)) {
      add(record.mcp_server);
      add(record.additional_kwargs?.mcp_server);
    }
    if (!Array.isArray(record.tool_calls)) continue;
    for (const call of record.tool_calls) {
      if (!call || typeof call !== "object") continue;
      const toolCall = call as { name?: unknown; mcp_server?: unknown };
      if (isChunkSearch(toolCall.name)) add(toolCall.mcp_server);
    }
  }
  return servers;
}

/** True when a chunk search recorded the server that produced these citations. */
export function hasRecordedDocumentServer(): boolean {
  return chatServers.length > 0;
}

/** Remember those servers so a page picture is requested from one of them only. */
export function rememberChatServers(servers: readonly string[]): void {
  if (sameList(chatServers, servers)) return;
  chatServers = servers;
  resolvedTools = null;
}

/** The configured server that lists the document tools. The server name is not fixed. */
async function findDocumentTools(): Promise<DocumentTools | null> {
  if (!resolvedTools) {
    resolvedTools = lookupDocumentTools().then((found) => {
      if (!found) resolvedTools = null;
      return found;
    }, (error: unknown) => {
      resolvedTools = null;
      throw error;
    });
  }
  return resolvedTools;
}

async function lookupDocumentTools(): Promise<DocumentTools | null> {
  let servers: Record<string, unknown> = {};
  try {
    const structure = await fetchAgentStructure();
    servers = structure.mcp_servers ?? {};
  } catch {
    return null;
  }
  const candidates = chatServers.filter((server) => Object.prototype.hasOwnProperty.call(servers, server));
  const listed = await Promise.all(candidates.map(async (server) => {
    try {
      return { server, tools: await listMcpAppTools(server), auth: null };
    } catch (error) {
      if (error instanceof McpAuthorizationRequired) return { server, tools: null, auth: error };
      return { server, tools: null, auth: null };
    }
  }));
  for (const item of listed) {
    const names = (item.tools?.tools ?? [])
      .map((tool) => tool.name)
      .filter((name): name is string => typeof name === "string" && name.length > 0);
    const imageTool = names.find((name) => matchesTool(name, IMAGE_TOOL)) ?? null;
    const documentTool = names.find((name) => matchesTool(name, DOCUMENT_TOOL)) ?? null;
    if (imageTool || documentTool) return { server: item.server, imageTool, documentTool };
  }
  const auth = listed.find((item) => item.auth)?.auth;
  if (auth) throw auth;
  return null;
}

export type McpToolCaller = (
  mcpName: string,
  name: string,
  args: Record<string, unknown>,
) => Promise<{ content?: unknown; isError?: boolean }>;

const inflightImages = new Map<string, Promise<CitationImage[]>>();
const storedImages = new Map<string, CitationImage[]>();

function imageKey(pipeline: string, chunkId: string): string {
  return `${pipeline}:${chunkId}`;
}

/** The page image, if this session already fetched it. `undefined` means it has not finished. */
export function peekPageImage(pipeline: string, chunkId: string): CitationImage | null | undefined {
  const stored = storedImages.get(imageKey(pipeline, chunkId));
  if (!stored) return undefined;
  return stored[0] ?? null;
}

/** Drop one saved picture so the page can be requested again. */
export function forgetPageImage(pipeline: string, chunkId: string): void {
  storedImages.delete(imageKey(pipeline, chunkId));
}

export function clearCitedPageCache(): void {
  resolvedTools = null;
  chatServers = [];
  inflightImages.clear();
  storedImages.clear();
}

async function readImages(pipeline: string, chunkId: string, callTool: McpToolCaller): Promise<CitationImage[]> {
  const found = await findDocumentTools();
  if (!found?.imageTool) throw new Error("No citation image tool");
  const result = await callTool(found.server, found.imageTool, {
    pipeline_name: pipeline,
    chunk_id: chunkId,
    mode: "highlight",
  });
  return citationImagesFromContent(result.content);
}

/** One fetch per chunk for the whole session. A later open reuses the stored image. */
export function loadPageImages(
  pipeline: string,
  chunkId: string,
  existing: CitationImage[],
  callTool: McpToolCaller,
): Promise<CitationImage[]> {
  if (existing.length > 0) return Promise.resolve(existing);
  if (!pipeline || !chunkId) return Promise.resolve([]);
  const key = imageKey(pipeline, chunkId);
  const stored = storedImages.get(key);
  if (stored) return Promise.resolve(stored);
  const current = inflightImages.get(key);
  if (current !== undefined) return current;
  const pending = readImages(pipeline, chunkId, callTool).then((images) => {
    storedImages.set(key, images);
    return images;
  }).finally(() => {
    inflightImages.delete(key);
  });
  inflightImages.set(key, pending);
  return pending;
}
