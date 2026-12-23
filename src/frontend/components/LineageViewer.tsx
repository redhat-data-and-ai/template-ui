import { useCallback, useMemo, useState } from 'react';
import { useSelector } from 'react-redux';
import type { RootState } from '../redux/store';
import { parseMcpApp } from '../types/mcp-apps';
import { expandLineage, type LineageResult } from '../services/lineage';
import { LineageGraph, parseLineage, type Direction } from './lineage';
import { McpAppHost } from './McpAppHost';
import { ViewerFrame } from './ViewerFrame';

export function LineageViewer({descriptor}: {descriptor: LineageResult}) {
  const enabled = useSelector((state: RootState) => state.config.features?.mcp_apps_enabled === true);
  const [widgetFailed, setWidgetFailed] = useState(false);
  const fallback = useCallback(() => setWidgetFailed(true), []);
  const offset = descriptor.arguments?.offset;
  const graph = useMemo(() => parseLineage(descriptor.result, offset), [descriptor.result, offset]);
  const expand = useCallback((guid: string, direction: Direction, offset?: number) =>
    expandLineage(descriptor, guid, direction, offset), [descriptor]);
  const sandbox = window.APP_DATA?.mcpSandboxOrigin;
  // Host-only cookies are shared across ports on the same hostname.
  const isolated = sandbox && new URL(sandbox).hostname !== window.location.hostname;
  const app = isolated && !widgetFailed ? parseMcpApp(descriptor) : null;
  if (!enabled || (!graph && !app)) return null;
  const canExpand = descriptor.lineageScope && (!descriptor.visibility || descriptor.visibility.includes('app'));
  return (
    <ViewerFrame title="Data lineage" lineage>
      {display => app ? (
        <McpAppHost mcpApp={app} toolName={descriptor.toolName} display={display}
          onUnavailable={fallback} className="h-full" />
      ) : graph && (
        <LineageGraph graph={graph} expand={canExpand ? expand : undefined} fullscreen={display.mode === 'fullscreen'} />
      )}
    </ViewerFrame>
  );
}
