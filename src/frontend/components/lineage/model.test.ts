import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { inDirection, mergeLineage, parseLineage, type LineageData } from './model';
import { useLineage } from './useLineage';

const nodes = [
  { guid: 'a', name: 'Orders', typeName: 'Table', url: 'https://example.atlan.com/assets/a' },
  { guid: 'b', name: 'Report', typeName: 'View' },
  { guid: 'c', name: 'Orders', typeName: 'DbtModel' },
];
const graph = {
  roots: ['a'], direction: 'DOWNSTREAM', nodes: nodes.slice(0, 2),
  edges: [{ source: 'a', target: 'b', via_process_guids: ['t', 'missing'] }],
  process_map: { t: { name: 'Daily build' } },
};
const page = parseLineage(graph)!;

describe('parseLineage', () => {
  const catalog = {
    base_entity_guid: 'a', direction: 'DOWNSTREAM', error: null, has_more: true,
    guid_entity_map: {
      a: { guid: 'a', typeName: 'Table', attributes: { name: 'Orders', schemaName: 'Sales' } },
      b: { guid: 'b', typeName: 'View', displayText: 'Report' },
    },
    relations: [{ from_entity_id: 'a', to_entity_id: 'b', via_process_guids: ['p'] }],
    process_map: { p: { attributes: { name: 'Daily build' } } },
  };

  it('resolves catalog entities, process labels and relation pagination by GUID', () => {
    const parsed = parseLineage({ structuredContent: catalog }, 4)!;
    expect(parsed.roots).toEqual(['a']);
    expect(parsed.nodes).toMatchObject([
      { guid: 'a', name: 'Orders', typeName: 'Table', schemaName: 'Sales' },
      { guid: 'b', name: 'Report', typeName: 'View' },
    ]);
    expect(parsed.edges).toEqual(page.edges);
    expect(parsed.nextOffset).toBe(5);
    expect(parseLineage({ ...catalog, has_more: false })?.nextOffset).toBeUndefined();
    expect(parseLineage({ ...catalog, relations: [] })?.nextOffset).toBeUndefined();
  });

  it.each([
    { error: 'Unavailable' }, { base_entity_guid: 'absent' }, { guid_entity_map: [] },
    { guid_entity_map: { ...catalog.guid_entity_map, a: { guid: 'b', name: 'Orders' } } },
    { relations: [null] }, { relations: [{ from_entity_id: 'a', to_entity_id: 'unknown' }] },
  ])('rejects catalog errors, contradictory identities and missing endpoints %#', (patch) => {
    expect(parseLineage({ ...catalog, ...patch })).toBeNull();
  });

  it('preserves asset identity, safe links and process names, ignoring unrecognized data', () => {
    const result = parseLineage({ structuredContent: { ...graph, internal: 'not for display' } })!;
    expect(result.nodes[0].url).toBe(nodes[0].url);
    expect(result.edges).toEqual([{ source: 'a', target: 'b', processes: ['Daily build'] }]);
    expect(result).not.toHaveProperty('internal');
    expect(parseLineage({ structured_content: graph })).toEqual(result);
    expect(parseLineage({ lineage: graph })).toEqual(result);
  });

  it.each(['http://example.atlan.com', 'https://atlan.com.evil.invalid', 'https://user:secret@atlan.com', 'javascript:alert(1)', '/relative'])(
    'omits unsafe URL %s', (url) => {
      const result = parseLineage({ ...graph, nodes: [{...nodes[0], url}, nodes[1]] });
      expect(result?.nodes[0].url).toBeUndefined();
    },
  );

  it.each([
    undefined, JSON.stringify(graph), { content: [{ type: 'text', text: JSON.stringify(graph) }] },
    { ...graph, roots: ['missing'] }, { ...graph, edges: [{ source: 'missing', target: 'a' }] },
    { ...graph, direction: 'UNKNOWN' }, { ...graph, nodes: [nodes[0], nodes[0]] },
    { ...graph, edges: undefined }, { ...graph, isError: true }, { structuredContent: graph, isError: true },
  ])('ignores incomplete, denied or unstructured data %#', (input) => {
    expect(parseLineage(input)).toBeNull();
  });

  it('follows only directed edges from multiple roots despite duplicate names, cycles and shared children', () => {
    const both = parseLineage({
      ...graph, nodes, roots: ['a', 'c'], direction: 'BOTH',
      edges: [...graph.edges, { source: 'c', target: 'b' }, { source: 'b', target: 'a' }],
    })!;
    expect(inDirection(both, 'BOTH').nodes).toHaveLength(3);
    expect(inDirection(both, 'DOWNSTREAM').edges).toHaveLength(3);
    expect(inDirection({ ...both, roots: ['a'] }, 'DOWNSTREAM').edges).toHaveLength(2);
    expect(inDirection({ ...both, roots: ['b'] }, 'UPSTREAM').edges).toHaveLength(3);
    expect(mergeLineage(both, page)).toEqual(both);
  });

  it('never infers an edge from the order of a list of assets', () => {
    const result = parseLineage({ ...graph, nodes, edges: [] })!;
    expect(inDirection(result, 'DOWNSTREAM').nodes).toEqual([page.nodes[0]]);
    expect(result.edges).toEqual([]);
  });
});

describe('interactive traversal', () => {
  it('uses a page offset once and merges shared assets without changing roots', async () => {
    const next = parseLineage({ ...graph, nodes, edges: [...graph.edges, { source: 'a', target: 'c' }] })!;
    const expand = vi.fn().mockResolvedValue(next);
    const first = parseLineage({ ...graph, has_more: true, next_offset: 3 })!;
    const { result } = renderHook(() => useLineage({ graph: first, expand }));
    expect(result.current.action('a', 'DOWNSTREAM')?.more).toBe(true);
    await act(async () => result.current.action('a', 'DOWNSTREAM')!.run());
    expect(expand).toHaveBeenCalledWith('a', 'DOWNSTREAM', 3);
    expect(result.current.action('a', 'DOWNSTREAM')).toBeUndefined();
    expect(result.current.visible.nodes).toHaveLength(3);
    expect(result.current.visible.edges).toHaveLength(2);
    expect(result.current.visible.roots).toEqual(['a']);
  });

  it('caches alternate directions and traverses upstream without reversing source and target', async () => {
    const source = { ...page.nodes[0], guid: 'c', name: 'Events' };
    const incoming: LineageData = {
      ...page, direction: 'UPSTREAM', nodes: [page.nodes[0], source],
      edges: [{ source: 'c', target: 'a', processes: [] }],
    };
    const expand = vi.fn().mockResolvedValue(incoming);
    const { result } = renderHook(() => useLineage({ graph: page, expand }));
    await act(async () => result.current.changeDirection('UPSTREAM'));
    expect(expand).toHaveBeenCalledWith('a', 'UPSTREAM', undefined);
    expect(result.current.visible.edges).toEqual(incoming.edges);
    await act(async () => result.current.changeDirection('DOWNSTREAM'));
    expect(result.current.visible.edges).toEqual(page.edges);
    await act(async () => result.current.changeDirection('UPSTREAM'));
    expect(expand).toHaveBeenCalledTimes(1);
  });

  it('keeps the old graph on rejection or a mismatched root and allows retries', async () => {
    const expand = vi.fn().mockRejectedValueOnce(new Error('Denied')).mockResolvedValueOnce(page);
    const { result } = renderHook(() => useLineage({ graph: page, expand }));
    for (let i = 0; i < 2; i++) {
      await act(async () => result.current.action('b', 'DOWNSTREAM')!.run());
      expect(result.current.error).toBe(true);
      expect(result.current.visible).toEqual(page);
      expect(result.current.loading).toBe(false);
    }
  });

  it('disables network actions without an authorized expansion callback', () => {
    const { result } = renderHook(() => useLineage({ graph: page }));
    expect(result.current.action('b', 'DOWNSTREAM')).toBeUndefined();
    expect(result.current.canSwitch('UPSTREAM')).toBe(false);
  });
});
