import { lazy, Suspense } from 'react';
import type { Direction, LineageData } from './model';

export interface LineageGraphProps {
  graph: LineageData;
  expand?: (guid: string, direction: Direction, offset?: number) => Promise<LineageData>;
  fullscreen?: boolean;
}

const Canvas = lazy(() => import('./Canvas'));

export function LineageGraph(props: LineageGraphProps) {
  return (
    <Suspense fallback={<div role="status" className="p-4 text-sm">Loading lineage…</div>}>
      <Canvas {...props} />
    </Suspense>
  );
}
