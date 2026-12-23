import { assert, beforeEach, describe, expect, it, vi } from 'vitest';
import { delegatedLineage, directLineage, expandLineage, lineageResult } from './lineage';
import { callMcpAppTool, listMcpAppTools } from './mcp-apps-api';

vi.mock('./mcp-apps-api', () => ({ callMcpAppTool: vi.fn(), listMcpAppTools: vi.fn() }));
const view = {
  server: 'catalog-1', toolName: 'traverse_lineage_tool', toolCallId: 'call', lineageScope: 'opaque',
  visibility: ['model', 'app'],
  arguments: { guids: ['original'], outcome_id: 'run', limit: 5, user_query: 'private', extra: 'ignore' },
  result: { structuredContent: {
    roots: ['a'], direction: 'UPSTREAM', nodes: [{ guid: 'a', name: 'Orders' }], edges: [],
  } },
};
const schema = {
  name: view.toolName,
  inputSchema: {
    properties: { guids: {}, direction: { enum: ['upstream', 'downstream'] }, immediate_neighbors: {},
      offset: {}, outcome_id: {}, user_query: {}, extra: {} },
    required: ['guids', 'direction', 'outcome_id'],
  },
};

describe('lineage artifacts', () => {
  it('accepts native and widget results, never text or unrelated tool results', () => {
    const widget = { ...view, resourceUri: 'ui://catalog/lineage' };
    expect(directLineage({ mcpApp: widget })).toEqual(widget);
    expect(directLineage({ artifact: { lineage: view } })).toMatchObject(view);
    expect(directLineage({ artifact: JSON.stringify(view) })).toBeUndefined();
    expect(directLineage({ status: 'error', mcpApp: widget })).toBeUndefined();
    expect(lineageResult({ ...view, resourceUri: 'https://other.test' })?.resourceUri).toBeUndefined();
    expect(lineageResult({ ...view, toolName: 'traverse_lineage' })?.toolName).toBe('traverse_lineage');
  });

  it.each([{ result: { isError: true } }, { toolName: 'search' }, { visibility: ['app'] },
    { server: '..' }, { server: 'catalog/../other' }, { lineageScope: {} }, { result: [] }])(
    'rejects invalid view %o', patch => expect(lineageResult({ ...view, ...patch })).toBeUndefined(),
  );

  it('keeps successful sibling traversals distinct while deduplicating replay', () => {
    const items = delegatedLineage({ mcp_apps: [view, view, { ...view, toolName: 'search' },
      { ...view, toolCallId: undefined }, { ...view, toolCallId: 'other' }] });
    expect(items.map(item => item.toolCallId)).toEqual(['call', 'other']);
    expect(delegatedLineage({ lineage: view })).toEqual([]);
  });
});

describe('interactive reads', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it.each(['traverse_lineage', 'traverse_lineage_tool'])(
    'replays a prefixed %s widget read-only without upgrading its permissions', async toolName => {
      const saved = { ...view, toolName: `old_catalog_${toolName}`, resourceUri: 'ui://catalog/lineage' };
      expect(directLineage({ mcpApp: saved })).toBeUndefined();
      const replay = directLineage({ mcpApp: { ...saved, lineageScope: undefined } });
      assert.isDefined(replay);
      expect(replay).toMatchObject({ toolName, result: view.result, resourceUri: saved.resourceUri });
      expect(replay.lineageScope).toBeUndefined();
      await expect(expandLineage(replay, 'a', 'UPSTREAM')).rejects.toThrow();
      expect(listMcpAppTools).not.toHaveBeenCalled();
      expect(callMcpAppTool).not.toHaveBeenCalled();
    },
  );

  it('resolves a paged schema and sends the scope separately from only applicable arguments', async () => {
    vi.mocked(listMcpAppTools).mockResolvedValueOnce({ tools: [], nextCursor: 'second' })
      .mockResolvedValueOnce({ tools: [schema] });
    vi.mocked(callMcpAppTool).mockResolvedValueOnce(view.result);
    expect((await expandLineage(view, 'a', 'UPSTREAM', 5)).roots).toEqual(['a']);
    expect(listMcpAppTools).toHaveBeenLastCalledWith(view.server, 'second');
    expect(callMcpAppTool).toHaveBeenCalledExactlyOnceWith(view.server, view.toolName, {
      guids: ['a'], direction: 'upstream', outcome_id: 'run', offset: 5, immediate_neighbors: true,
    }, 'opaque');
  });

  it('denies missing scope and model-only initial results before discovery', async () => {
    for (const patch of [{ lineageScope: undefined }, { visibility: ['model'] }]) {
      await expect(expandLineage({ ...view, ...patch }, 'a', 'UPSTREAM')).rejects.toThrow();
    }
    expect(listMcpAppTools).not.toHaveBeenCalled();
  });

  it('refuses visibility changes and unsupported schemas without calling a tool', async () => {
    for (const patch of [{ _meta: { ui: { visibility: ['model'] } } }, { inputSchema: {} },
      { inputSchema: { ...schema.inputSchema, required: ['unhandled'] } }]) {
      vi.mocked(listMcpAppTools).mockResolvedValueOnce({ tools: [{ ...schema, ...patch }] });
      await expect(expandLineage(view, 'a', 'UPSTREAM')).rejects.toThrow();
    }
    expect(callMcpAppTool).not.toHaveBeenCalled();
  });

  it('rejects unrelated roots, opposite direction, and failed results', async () => {
    vi.mocked(listMcpAppTools).mockResolvedValue({ tools: [schema] });
    vi.mocked(callMcpAppTool).mockResolvedValue(view.result);
    await expect(expandLineage(view, 'b', 'UPSTREAM')).rejects.toThrow();
    await expect(expandLineage(view, 'a', 'DOWNSTREAM')).rejects.toThrow();
    vi.mocked(callMcpAppTool).mockResolvedValueOnce({ ...view.result, isError: true });
    await expect(expandLineage(view, 'a', 'UPSTREAM')).rejects.toThrow();
  });
});
