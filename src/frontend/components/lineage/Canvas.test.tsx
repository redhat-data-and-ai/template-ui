import type { ComponentType } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Edge, EdgeProps, Node } from '@xyflow/react';
import Canvas from './Canvas';
import type { LineageData } from './model';

const viewport = { width: 800, height: 450 };
const controls = { zoomIn: vi.fn(), zoomOut: vi.fn(), fitView: vi.fn() };

interface LayoutProps {
  nodes: Node[];
  edges: Edge[];
  nodeTypes: { asset: ComponentType<Pick<Node, 'data'>> };
  edgeTypes: { transform: ComponentType<Pick<EdgeProps, 'data' | 'sourceX' | 'sourceY' | 'targetX' | 'targetY'>> };
  onMoveStart: (event: React.PointerEvent | null) => void;
}

// jsdom has no layout measurements. Use the computed Dagre positions to render
// the real node and edge components without React Flow's viewport and portals.
vi.mock('@xyflow/react', async importOriginal => ({
  ...await importOriginal<typeof import('@xyflow/react')>(),
  ReactFlowProvider: ({ children }) => children,
  EdgeLabelRenderer: ({ children }) => children,
  Handle: () => null,
  BaseEdge: () => null,
  useViewportStore: select => select(viewport),
  useReactFlow: () => controls,
  ReactFlow({ nodes, edges, nodeTypes, edgeTypes, onMoveStart }: LayoutProps) {
    const Asset = nodeTypes.asset;
    const Transform = edgeTypes.transform;
    const position = (id: string) => nodes.find(node => node.id === id).position;
    return (
      <div data-testid="viewport" onPointerDown={onMoveStart} onScroll={() => onMoveStart(null)}>
        {nodes.map(node => (
          <div key={node.id} role={node.ariaRole} aria-label={node.ariaLabel} style={{ width: node.width }}>
            <Asset data={node.data} />
          </div>
        ))}
        {edges.map(edge => (
          <Transform key={edge.id} data={edge.data}
            sourceX={position(edge.source).x} sourceY={position(edge.source).y}
            targetX={position(edge.target).x} targetY={position(edge.target).y} />
        ))}
      </div>
    );
  },
}));

const orders = {
  guid: 'a', name: 'Orders', typeName: 'Table', connectorName: 'Snowflake',
  databaseName: 'Sales', schemaName: 'Shop', qualifiedName: 'Sales.Shop.Orders',
  url: 'https://example.atlan.com/assets/a',
};
const graph: LineageData = {
  roots: ['a'], direction: 'BOTH',
  nodes: [orders, { guid: 'b', name: 'Report', typeName: 'Dashboard' },
    { guid: 'c', name: 'Events', typeName: 'DbtModel' }],
  edges: [
    { source: 'a', target: 'b', processes: ['Daily build', 'Aggregate'] },
    { source: 'c', target: 'a', processes: [] },
  ],
};
const button = (name: string) => screen.getByRole('button', { name });

describe('lineage canvas', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    viewport.width = 800;
  });

  it('describes assets on hover, focus and click, and dismisses tooltips on Escape or pan', () => {
    render(<Canvas graph={graph} />);
    const root = within(screen.getByRole('group', { name: 'Orders' })).getByTestId('lineage-node');
    expect(root).toHaveAttribute('data-root', 'true');
    expect(screen.getByRole('link', { name: 'Open Orders in Atlan' })).toHaveAttribute('href', orders.url);
    fireEvent.mouseEnter(root);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Sales.Shop.Orders');
    fireEvent.mouseLeave(root);
    expect(screen.queryByRole('tooltip')).toBeNull();
    const inspect = button('Inspect Orders');
    fireEvent.focus(inspect);
    expect(inspect).toHaveAccessibleDescription(/Table · Snowflake/);
    fireEvent.keyDown(inspect, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(inspect);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Sales / Shop');
    // Automatic fit-view moves have no source event. Keep the inspection open.
    fireEvent.scroll(screen.getByTestId('viewport'));
    expect(screen.getByRole('tooltip')).toHaveTextContent('Sales / Shop');
    fireEvent.pointerDown(screen.getByTestId('viewport'));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows only named processes and filters the returned graph by direction', () => {
    render(<Canvas graph={graph} />);
    const process = button('Transformation: Daily build, Aggregate');
    fireEvent.focus(process);
    expect(process).toHaveAccessibleDescription(/Daily build.*Aggregate/);
    fireEvent.blur(process);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(button('Upstream'));
    expect(screen.getByText('Events')).toBeVisible();
    expect(screen.queryByText('Report')).toBeNull();
    expect(screen.queryByRole('button', { name: /Transformation/ })).toBeNull();
    fireEvent.click(button('Downstream'));
    expect(screen.queryByText('Events')).toBeNull();
    expect(screen.getByText('Report')).toBeVisible();
    fireEvent.click(button('Both'));
    expect(button('Both')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('3 assets')).toBeVisible();
  });

  it('refits narrower nodes on resize and uses the active layout for manual zoom and fit', async () => {
    const { rerender } = render(<Canvas graph={graph} />);
    const nodeWidth = () => parseFloat(screen.getAllByTestId('lineage-node')[0].parentElement.style.width);
    const width = nodeWidth();
    await waitFor(() => expect(controls.fitView).toHaveBeenCalled());
    viewport.width = 360;
    rerender(<Canvas graph={graph} />);
    expect(nodeWidth()).toBeLessThan(width);
    await waitFor(() => expect(controls.fitView).toHaveBeenLastCalledWith(expect.objectContaining({ maxZoom: 1 })));
    fireEvent.click(button('Zoom in'));
    fireEvent.click(button('Zoom out'));
    expect(controls.zoomIn).toHaveBeenCalledOnce();
    expect(controls.zoomOut).toHaveBeenCalledOnce();
    controls.fitView.mockClear();
    fireEvent.click(button('Fit view'));
    expect(controls.fitView).toHaveBeenCalledWith(expect.objectContaining({ maxZoom: 1 }));
  });

  it('blocks duplicate reads while a page loads, retains the graph on error and permits retry', async () => {
    const next = { guid: 'd', typeName: 'View', name: 'Snapshot' };
    const expand = vi.fn().mockRejectedValueOnce(new Error('private error')).mockResolvedValueOnce({
      roots: ['a'], direction: 'DOWNSTREAM', nodes: [orders, next],
      edges: [{ source: 'a', target: 'd', processes: [] }],
    });
    render(<Canvas graph={{ ...graph, direction: 'DOWNSTREAM', nextOffset: 1 }} expand={expand} />);
    const more = button('Load more downstream from Orders');
    fireEvent.click(more);
    expect(screen.getByRole('status')).toHaveTextContent('Loading lineage');
    expect(more).toBeDisabled();
    expect(button('Expand downstream from Report')).toBeDisabled();
    expect(button('Upstream')).toBeDisabled();
    expect(await screen.findByRole('alert')).toHaveTextContent('Try again');
    expect(screen.queryByText(/private error/)).toBeNull();
    expect(screen.getByText('Report')).toBeVisible();
    fireEvent.click(more);
    expect(expand).toHaveBeenLastCalledWith('a', 'DOWNSTREAM', 1);
    expect(await screen.findByText('Snapshot')).toBeVisible();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(more).not.toBeInTheDocument();
  });

  it('explains a read-only result with no neighbors', () => {
    render(<Canvas graph={{ roots: ['a'], direction: 'UPSTREAM', nodes: [orders], edges: [] }} />);
    expect(screen.getByText('1 asset')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('No related assets returned.');
    expect(button('Downstream')).toBeDisabled();
    expect(screen.queryByRole('button', { name: /Expand|Load more/ })).toBeNull();
  });
});
