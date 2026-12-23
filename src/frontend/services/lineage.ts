import { callMcpAppTool, listMcpAppTools } from './mcp-apps-api';
import { parseLineage, type Direction } from '../components/lineage/model';
import type { McpAppDescriptor } from '../types/mcp-apps';

export type LineageResult = Omit<McpAppDescriptor, 'resourceUri'> & {
  toolName: string;
  toolCallId?: string;
  resourceUri?: string;
};

function record(raw: unknown): raw is Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw);
}

const traversalNames = ['traverse_lineage_tool', 'traverse_lineage'] as const;

// Older MCP App snapshots kept LangChain's server prefix. They still need
// the restricted host, even if the descriptor is malformed or the read failed.
function traversalName(name: unknown) {
  if (typeof name !== 'string') return;
  return traversalNames.find(tool => name === tool || name.endsWith(`_${tool}`));
}

export function isLineageTool(name: unknown) {
  return traversalName(name) !== undefined;
}

/** Only examine the authenticated tool artifact, never assistant Markdown. */
export function lineageResult(raw: unknown): LineageResult | undefined {
  if (!record(raw) || !record(raw.result) || raw.result.isError) return;
  const toolName = traversalName(raw.toolName);
  // Only an exact server tool name may carry an interactive grant.
  if (!toolName || (toolName !== raw.toolName && raw.lineageScope !== undefined)) return;
  if (typeof raw.server !== 'string' || !/^[\w.-]+$/.test(raw.server) || /^\.{1,2}$/.test(raw.server)) return;
  if (raw.visibility !== undefined && (!Array.isArray(raw.visibility) || !raw.visibility.includes('model'))) return;
  if (raw.lineageScope !== undefined && (typeof raw.lineageScope !== 'string' || !raw.lineageScope)) return;
  return {
    server: raw.server,
    toolName,
    toolCallId: typeof raw.toolCallId === 'string' ? raw.toolCallId : undefined,
    resourceUri: typeof raw.resourceUri === 'string' && raw.resourceUri.startsWith('ui://') ? raw.resourceUri : undefined,
    lineageScope: typeof raw.lineageScope === 'string' ? raw.lineageScope : undefined,
    arguments: record(raw.arguments) ? raw.arguments : {},
    visibility: Array.isArray(raw.visibility) ? raw.visibility : undefined,
    result: raw.result,
  };
}

export function directLineage(call: {mcpApp?: unknown; artifact?: unknown; status?: string}) {
  if (call.status === 'error') return;
  return lineageResult(call.mcpApp) ?? lineageResult(record(call.artifact) ? call.artifact.lineage : undefined);
}

export function delegatedLineage(artifact: unknown) {
  if (!record(artifact) || !Array.isArray(artifact.mcp_apps)) return [];
  const items = new Map<string, LineageResult>();
  for (const entry of artifact.mcp_apps) {
    const item = lineageResult(entry);
    if (item?.toolCallId) items.set(item.toolCallId, item);
  }
  return [...items.values()];
}

const unavailable = 'This connection does not allow interactive lineage expansion.';

/** Recheck the server's live schema and visibility before each user-initiated read. */
export async function expandLineage(
  descriptor: LineageResult, guid: string, direction: Direction, offset?: number,
) {
  const {server, toolName, visibility, lineageScope} = descriptor;
  if (!lineageScope || (visibility && !visibility.includes('app'))) throw new Error(unavailable);
  let cursor: string | undefined;
  for (let page = 0; page < 20; ++page) {
    const result = await listMcpAppTools(server, cursor);
    const tool = result.tools?.find(entry => entry.name === toolName);
    if (tool) {
      const meta = record(tool._meta) && record(tool._meta.ui) ? tool._meta.ui : {};
      if (meta.visibility !== undefined && (!Array.isArray(meta.visibility) || !meta.visibility.includes('app'))) break;
      const schema = tool.inputSchema;
      if (!record(schema) || !record(schema.properties)) break;
      const props = schema.properties;
      if (!props.direction || (!props.guids && !props.guid) || (offset != null && !props.offset)) break;
      const choices = record(props.direction) ? props.direction.enum : undefined;
      const args: Record<string, unknown> = {
        ...(props.guids ? {guids: [guid]} : {guid}),
        direction: Array.isArray(choices) ? choices.find(v => typeof v === 'string' && v.toUpperCase() === direction) : direction,
      };
      if (!args.direction) break;
      if (props.immediate_neighbors) args.immediate_neighbors = true;
      if (props.offset && offset != null) args.offset = offset;
      // Preserve only schema-declared context from the originating call.
      for (const key of ['rationale', 'objective', 'outcome_id', 'model_name', 'limit', 'size', 'attributes']) {
        const value = descriptor.arguments?.[key];
        if (props[key] && value != null) args[key] = value;
      }
      if (Array.isArray(schema.required) && schema.required.some(key => typeof key !== 'string' || args[key] == null)) break;
      const response = await callMcpAppTool(server, toolName, args, lineageScope);
      const graph = parseLineage(response, offset);
      if (!graph?.roots.includes(guid) || (graph.direction !== direction && graph.direction !== 'BOTH')) throw new Error('No matching lineage was returned for this asset.');
      return graph;
    }
    cursor = result.nextCursor;
    if (!cursor) break;
  }
  throw new Error(unavailable);
}
