import { createContext, useContext, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  BaseEdge, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider,
  getBezierPath, useReactFlow, useViewportStore, type Edge, type EdgeProps, type Node, type NodeProps,
} from '@xyflow/react';
import { Graph, layout } from '@dagrejs/dagre';
import {
  ArrowLeft, ArrowRight, Box, ChartNoAxesCombined, Cog, ExternalLink, FolderTree,
  LoaderCircle, Minus, Plus, Scan, Snowflake, Table2, PanelsTopLeft,
} from 'lucide-react';
import type { LineageGraphProps } from './LineageGraph';
import type { Direction, LineageAsset, LineageData } from './model';
import { useLineage } from './useLineage';
import '@xyflow/react/dist/base.css';
import './lineage.css';

const height = 86;
// Leave room for the controls anchored outside each asset's layout bounds.
// React Flow 13 interprets numeric padding in pixels.
const desktopFit = { padding: { x: 32, y: 24 }, maxZoom: 1.15 };
const compactFit = { padding: { x: 22, y: 24 }, maxZoom: 1 };
const sides: Direction[] = ['UPSTREAM', 'DOWNSTREAM'];
type AssetNode = Node<{ asset: LineageAsset; root: boolean }, 'asset'>;
type ProcessEdge = Edge<{ processes: string[] }, 'transform'>;
type Tip = { anchor: HTMLElement; content: ReactNode; id: string };
const GraphActions = createContext<{
  action: ReturnType<typeof useLineage>['action'];
  show: (tip: Tip | null) => void;
  describedBy?: string;
} | null>(null);

function useTip(content: ReactNode) {
  const id = useId();
  const { show, describedBy } = useContext(GraphActions)!;
  const open = (event: { currentTarget: HTMLElement }) => show({ anchor: event.currentTarget, content, id });
  const close = () => show(null);
  return {
    onMouseEnter: open,
    onFocus: open,
    onBlur: close,
    onMouseLeave: close,
    'aria-describedby': describedBy === id ? id : undefined,
  };
}

function Tooltip({ tip }: { tip: Tip }) {
  const ref = useRef<HTMLDivElement>(null);
  const transform = useViewportStore(state => state.transform);
  // Render outside the zoomed viewport so fine print stays legible at every scale.
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box?.parentElement) return;
    const frame = box.parentElement.getBoundingClientRect();
    const target = tip.anchor.getBoundingClientRect();
    const left = target.left + (target.width - box.offsetWidth) / 2 - frame.left;
    const above = target.top - frame.top - box.offsetHeight - 10;
    const top = above > 8 ? above : target.bottom - frame.top + 10;
    box.style.left = Math.max(8, Math.min(left, frame.width - box.offsetWidth - 8)) + 'px';
    box.style.top = Math.max(8, Math.min(top, frame.height - box.offsetHeight - 8)) + 'px';
  }, [tip, transform]);
  return <div ref={ref} className="lg-tooltip" role="tooltip" id={tip.id}>{tip.content}</div>;
}

function Asset({ data: { asset, root } }: NodeProps<AssetNode>) {
  const { action } = useContext(GraphActions)!;
  const location = [asset.databaseName, asset.schemaName].filter(Boolean).join(' / ');
  const dbt = /dbt/i.test(asset.connectorName ?? '') || /dbt/i.test(asset.typeName);
  const Icon = dbt ? Box : /dashboard|report/i.test(asset.typeName) ? ChartNoAxesCombined
    : /snowflake/i.test(asset.connectorName ?? '') ? Snowflake
    : /view/i.test(asset.typeName) ? PanelsTopLeft : Table2;
  const tooltip = useTip(
    <>
      <strong>{asset.name}</strong>{' '}
      <span>{[asset.typeName, asset.connectorName].filter(Boolean).join(' · ')}</span>
      {location && <span> {location}</span>}
      {asset.qualifiedName && <span> {asset.qualifiedName}</span>}
    </>,
  );
  return (
    <div className="lg-asset nopan" data-testid="lineage-node" data-guid={asset.guid} data-root={root}
      onMouseEnter={tooltip.onMouseEnter} onMouseLeave={tooltip.onMouseLeave}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="lg-kind"><Table2 size={12} />{asset.typeName.replace(/([a-z])([A-Z])/g, '$1 $2')}
        {root && <span>Root</span>}
      </div>
      <div className="lg-asset-name">
        <button type="button" className="lg-inspect" aria-label={`Inspect ${asset.name}`}
          aria-describedby={tooltip['aria-describedby']} onFocus={tooltip.onFocus}
          onBlur={tooltip.onBlur} onClick={tooltip.onFocus}>
          <Icon size={18} className={dbt ? 'lg-dbt' : 'lg-warehouse'} />
          <strong>{asset.name}</strong>
        </button>
        {asset.url && (
          <a aria-label={`Open ${asset.name} in Atlan`} href={asset.url} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={14} />
          </a>
        )}
      </div>
      <div className="lg-location">{location || asset.connectorName || asset.qualifiedName}</div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
      {sides.map((side) => {
        const control = action(asset.guid, side);
        if (!control) return null;
        const label = `${control.more ? 'Load more' : 'Expand'} ${side.toLowerCase()} from ${asset.name}`;
        return (
          <button key={side} type="button" className="lg-expand" data-side={side} data-more={control.more}
            aria-label={label} title={label} disabled={control.disabled} onClick={control.run}>
            <Plus size={15} />{control.more && 'More'}
          </button>
        );
      })}
    </div>
  );
}

function Transform(props: EdgeProps<ProcessEdge>) {
  const [path, x, y] = getBezierPath(props);
  const names = props.data?.processes ?? [];
  const tooltip = useTip(<><strong>Transformation</strong>{names.map((name) => <span key={name}> {name}</span>)}</>);
  return (
    <>
      <BaseEdge path={path} markerEnd={props.markerEnd} />
      {names.length > 0 && (
        <EdgeLabelRenderer>
          <button type="button" className="lg-process nopan" aria-label={`Transformation: ${names.join(', ')}`}
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }} {...tooltip}>
            <Cog size={15} />
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const nodeTypes = { asset: Asset };
const edgeTypes = { transform: Transform };

function diagram(graph: LineageData, compact: boolean) {
  const width = compact ? 176 : 248;
  const dag = new Graph().setGraph({ rankdir: 'LR', ranksep: compact ? 64 : 114, nodesep: 38 });
  // Use local layout IDs, leaving the server's identifiers out of SVG attributes.
  const ids = new Map(graph.nodes.map(({ guid }, index) => [guid, 'n' + index]));
  for (const id of ids.values()) dag.setNode(id, { width, height });
  const edges: ProcessEdge[] = graph.edges.map((edge, index) => {
    const source = ids.get(edge.source)!;
    const target = ids.get(edge.target)!;
    dag.setEdge(source, target, {});
    return {
      id: 'e' + index, source, target, type: 'transform', data: { processes: edge.processes },
      markerEnd: { type: MarkerType.ArrowClosed, color: 'var(--lg-wire)', width: 17, height: 17 },
    };
  });
  layout(dag);
  const nodes: AssetNode[] = graph.nodes.map((asset) => {
    const id = ids.get(asset.guid)!;
    const { x, y } = dag.node(id);
    return {
      id, width, height, type: 'asset', data: { asset, root: graph.roots.includes(asset.guid) },
      // React Flow adds aria-roledescription to the wrapper even when only the controls take focus.
      ariaRole: 'group', ariaLabel: asset.name,
      position: { x: x - width / 2, y: y - height / 2 },
    };
  });
  return { nodes, edges };
}

function InteractiveCanvas(props: LineageGraphProps) {
  const { visible, direction, action, changeDirection, loading, error, canSwitch } = useLineage(props);
  const viewportWidth = useViewportStore((state) => state.width);
  const viewportHeight = useViewportStore((state) => state.height);
  const compact = viewportWidth > 0 && viewportWidth < 510;
  const fitOptions = compact ? compactFit : desktopFit;
  const { nodes, edges } = useMemo(() => diagram(visible, compact), [visible, compact]);
  const [tip, show] = useState<Tip | null>(null);
  const id = useId().replace(/[^\w-]/g, '');
  const { zoomIn, zoomOut, fitView } = useReactFlow();
  useLayoutEffect(() => show(null), [nodes]);
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => void fitView(fitOptions));
    return () => cancelAnimationFrame(frame);
  }, [nodes, viewportWidth, viewportHeight, fitOptions, fitView]);

  return (
    <GraphActions.Provider value={{ action, show, describedBy: tip?.id }}>
      <div className="lineage-graph" data-testid="lineage-graph" data-fullscreen={props.fullscreen}
        role="region" aria-label="Data lineage" aria-busy={loading}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && tip) {
            event.preventDefault();
            event.stopPropagation();
            show(null);
          }
        }}>
        <div className="lg-stage">
          <ReactFlow id={`lineage-${id}`} nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
            nodesConnectable={false} nodesDraggable={false} elementsSelectable={false} nodesFocusable={false}
            edgesFocusable={false} deleteKeyCode={null} minZoom={0.1} maxZoom={2.5}
            onMoveStart={event => { if (event) show(null); }} fitView fitViewOptions={fitOptions} />
          {tip && <Tooltip tip={tip} />}
          {loading && <div className="lg-notice" role="status"><LoaderCircle className="animate-spin" size={14} />Loading lineage…</div>}
          {error && <div className="lg-notice" role="alert">Couldn’t load more lineage. Try again.</div>}
          {!loading && !error && !edges.length && <div className="lg-notice" role="status">No related assets returned.</div>}
        </div>
        <div className="lg-toolbar">
          <div role="group" aria-label="Lineage direction">
            <button type="button" onClick={() => changeDirection('UPSTREAM')} disabled={loading || !canSwitch('UPSTREAM')}
              aria-pressed={direction === 'UPSTREAM'} aria-label="Upstream"><ArrowLeft size={15}/>Upstream</button>
            {props.graph.direction === 'BOTH' && (
              <button type="button" onClick={() => changeDirection('BOTH')} disabled={loading}
                aria-pressed={direction === 'BOTH'}>Both</button>
            )}
            <button type="button" onClick={() => changeDirection('DOWNSTREAM')} disabled={loading || !canSwitch('DOWNSTREAM')}
              aria-pressed={direction === 'DOWNSTREAM'} aria-label="Downstream">Downstream<ArrowRight size={15}/></button>
          </div>
          <span className="lg-count"><FolderTree size={14} />{nodes.length} {nodes.length === 1 ? 'asset' : 'assets'}</span>
          <div role="group" aria-label="Graph view">
            <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => void zoomIn()}><Plus size={17} /></button>
            <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => void zoomOut()}><Minus size={17} /></button>
            <button type="button" aria-label="Fit view" title="Fit view" onClick={() => void fitView(fitOptions)}><Scan size={17} /></button>
          </div>
        </div>
      </div>
    </GraphActions.Provider>
  );
}

export default function Canvas(props: LineageGraphProps) {
  return <ReactFlowProvider><InteractiveCanvas {...props} /></ReactFlowProvider>;
}
