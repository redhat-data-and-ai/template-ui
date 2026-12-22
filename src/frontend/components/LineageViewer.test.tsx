import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { LineageViewer } from './LineageViewer';

const state = vi.hoisted(() => ({ config: { features: {mcp_apps_enabled: true} } }));
vi.mock('react-redux', () => ({useSelector: (select: (s: typeof state) => unknown) => select(state)}));
vi.mock('./McpAppHost', () => ({
  McpAppHost: ({ onUnavailable }: { onUnavailable: () => void }) => <button onClick={onUnavailable}>Widget</button>,
}));
vi.mock('./lineage/LineageGraph', () => ({
  LineageGraph: ({ expand }: { expand?: unknown }) => <div>{expand ? 'Interactive' : 'Read only'}</div>,
}));

const descriptor = {
  toolName: 'traverse_lineage', resourceUri: 'ui://catalog/lineage', server: 'catalog',
  result: {structuredContent: {direction: 'UPSTREAM', roots: ['x'], nodes: [{guid: 'x', name: 'Table'}], edges: []}},
};

afterEach(() => {
  vi.unstubAllGlobals();
  state.config.features.mcp_apps_enabled = true;
});

describe('lineage display choice', () => {
  it.each([undefined, window.location.origin, window.location.protocol + '//' + window.location.hostname + ':18882'])(
    'skips the widget without a separate hostname (%s)', mcpSandboxOrigin => {
      vi.stubGlobal('APP_DATA', {mcpSandboxOrigin});
      render(<LineageViewer descriptor={descriptor}/>);
      expect(screen.getByText('Read only')).toBeVisible();
      expect(screen.queryByText('Widget')).toBeNull();
    });

  it('prefers an isolated app and uses the same scoped graph on failure', () => {
    vi.stubGlobal('APP_DATA', {mcpSandboxOrigin: 'https://sandbox.example.test'});
    render(<LineageViewer descriptor={{...descriptor, lineageScope: 'opaque'}}/>);
    fireEvent.click(screen.getByText('Widget'));
    expect(screen.getByText('Interactive')).toBeVisible();
    expect(screen.queryByText('Widget')).toBeNull();
  });

  it('does not render either path when Apps are disabled', () => {
    state.config.features.mcp_apps_enabled = false;
    vi.stubGlobal('APP_DATA', {mcpSandboxOrigin: 'https://sandbox.example.test'});
    const {container} = render(<LineageViewer descriptor={descriptor}/>);
    expect(container).toBeEmptyDOMElement();
  });
});
