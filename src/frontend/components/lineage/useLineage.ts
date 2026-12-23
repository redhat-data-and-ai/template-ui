import { useMemo, useState } from 'react';
import type { LineageGraphProps } from './LineageGraph';
import { inDirection, mergeLineage, type Direction, type LineageData } from './model';

const key = (guid: string, direction: Direction) => JSON.stringify([guid, direction]);

function initialPages(graph: LineageData) {
  const pages = new Map<string, number | null>();
  const directions: Direction[] = graph.direction === 'BOTH' ? ['UPSTREAM', 'DOWNSTREAM'] : [graph.direction];
  for (const root of graph.roots) {
    for (const direction of directions) {
      // Offsets for combined requests can't safely be reused for a single asset.
      const single = graph.roots.length === 1 && directions.length === 1;
      pages.set(key(root, direction), single ? graph.nextOffset ?? null : null);
    }
  }
  return pages;
}

export function useLineage({ graph, expand }: LineageGraphProps) {
  const [loaded, setLoaded] = useState(graph);
  const [pages, setPages] = useState(() => initialPages(graph));
  const [direction, setDirection] = useState(graph.direction);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const visible = useMemo(() => inDirection(loaded, direction), [loaded, direction]);

  async function request(guids: string[], side: Direction, switchDirection = false) {
    if (loading || !expand) return;
    setLoading(true);
    setError(false);
    try {
      const updated = new Map(pages);
      let merged = loaded;
      for (const guid of guids) {
        const offset = updated.get(key(guid, side));
        if (offset === null) continue;
        const page = await expand(guid, side, offset);
        if (page.direction !== side || page.roots.length !== 1 || page.roots[0] !== guid) {
          throw new Error('Unexpected lineage response');
        }
        merged = mergeLineage(merged, page);
        const next = page.nextOffset;
        updated.set(key(guid, side), next && next > (offset ?? 0) ? next : null);
      }
      setLoaded(merged);
      setPages(updated);
      if (switchDirection) setDirection(side);
    } catch {
      // Keep the previous graph usable, and never display raw MCP errors.
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  function canSwitch(side: Direction) {
    return Boolean(expand) || graph.direction === 'BOTH' || graph.direction === side;
  }

  function changeDirection(side: LineageData['direction']) {
    if (loading || side === direction) return;
    setError(false);
    if (side === 'BOTH' || !expand || graph.roots.every((root) => pages.has(key(root, side)))) {
      setDirection(side);
    } else {
      void request(graph.roots, side, true);
    }
  }

  function action(guid: string, side: Direction) {
    if (!expand || (direction !== 'BOTH' && direction !== side)) return;
    const offset = pages.get(key(guid, side));
    if (offset === null) return;
    return {
      more: offset !== undefined,
      run: () => void request([guid], side),
      disabled: loading,
    };
  }
  return { visible, direction, loading, error, canSwitch, changeDirection, action };
}
