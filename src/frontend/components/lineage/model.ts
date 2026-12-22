export type Direction = 'UPSTREAM' | 'DOWNSTREAM';

export interface LineageAsset {
  guid: string;
  name: string;
  typeName: string;
  databaseName?: string;
  schemaName?: string;
  connectorName?: string;
  qualifiedName?: string;
  url?: string;
}

export interface LineageEdge {
  source: string;
  target: string;
  processes: string[];
}

export interface LineageData {
  roots: string[];
  direction: Direction | 'BOTH';
  nodes: LineageAsset[];
  edges: LineageEdge[];
  nextOffset?: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function assetLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        (url.hostname === 'atlan.com' || url.hostname.endsWith('.atlan.com'))) return url.href;
  } catch {
    // A link is optional. Never construct one from asset names or GUIDs.
  }
}

function distinct<T>(values: T[]) {
  return Array.from(new Set(values));
}

function entityName(entity: Record<string, unknown>) {
  const attrs = record(entity.attributes) ? entity.attributes : entity;
  return text(attrs.name) ?? text(entity.name) ?? text(entity.displayText);
}

/** Adapt Atlan's keyed graph without inferring connections from asset order. */
function fromEntityMap(raw: Record<string, unknown>, pageOffset: unknown) {
  const { base_entity_guid: base, guid_entity_map: entities, relations } = raw;
  if (!record(entities) || !Array.isArray(relations)) return null;
  const nodes = [];
  for (const [guid, entity] of Object.entries(entities)) {
    if (!record(entity) || (entity.guid !== undefined && entity.guid !== guid)) return null;
    const attrs = record(entity.attributes) ? entity.attributes : {};
    nodes.push({ ...attrs, ...entity, guid, name: entityName(entity) });
  }
  const edges = relations.map(edge => record(edge) ? {
    source: edge.from_entity_id, target: edge.to_entity_id, via_process_guids: edge.via_process_guids,
  } : null);
  // Atlan offsets count relations, including parallel connections before deduplication.
  const next = raw.has_more === true && relations.length && typeof pageOffset === 'number' &&
    Number.isSafeInteger(pageOffset) && pageOffset >= 0 ? pageOffset + relations.length : undefined;
  return {
    roots: Array.isArray(base) ? base : [base], nodes, edges, direction: raw.direction,
    process_map: raw.process_map, has_more: raw.has_more, next_offset: raw.next_offset ?? next,
  };
}

/** Keep the original orientation, combining parallel processes into a single edge. */
function combineEdges(edges: LineageEdge[]) {
  const connections = new Map<string, LineageEdge>();
  for (const edge of edges) {
    const key = JSON.stringify([edge.source, edge.target]);
    const prior = connections.get(key);
    connections.set(key, prior
      ? { ...edge, processes: distinct([...prior.processes, ...edge.processes]) }
      : edge);
  }
  return [...connections.values()];
}

/**
 * Only accept an explicit, connected-by-ID graph from structured tool output.
 * Lists of search hits, arbitrary text and model responses are not graph data.
 */
export function parseLineage(value: unknown, pageOffset: unknown = 0): LineageData | null {
  if (!record(value) || value.isError === true) return null;
  const payload = value.structuredContent ?? value.structured_content ?? value;
  if (!record(payload) || payload.isError === true) return null;
  const data = payload.lineage ?? payload;
  if (!record(data) || data.isError === true || data.error) return null;
  const raw = 'guid_entity_map' in data ? fromEntityMap(data, pageOffset) : data;
  if (!raw) return null;
  const { roots, direction, nodes, edges, process_map: processes, next_offset: offset } = raw;
  if (direction !== 'UPSTREAM' && direction !== 'DOWNSTREAM' && direction !== 'BOTH') return null;
  if (!Array.isArray(roots) || !roots.length || !Array.isArray(nodes) || !Array.isArray(edges)) return null;
  const assets = new Map<string, LineageAsset>();
  for (const node of nodes) {
    if (!record(node)) return null;
    const guid = text(node.guid);
    const name = text(node.name);
    if (!guid || !name || assets.has(guid)) return null;
    assets.set(guid, {
      guid, name,
      typeName: text(node.typeName) ?? 'Asset',
      connectorName: text(node.connectorName),
      schemaName: text(node.schemaName),
      databaseName: text(node.databaseName),
      qualifiedName: text(node.qualifiedName),
      url: assetLink(node.url),
    });
  }
  if (!roots.every((id) => typeof id === 'string' && assets.has(id))) return null;
  const connections: LineageEdge[] = [];
  for (const edge of edges) {
    if (!record(edge)) return null;
    const source = text(edge.source);
    const target = text(edge.target);
    if (!source || !target || !assets.has(source) || !assets.has(target)) return null;
    const names: string[] = [];
    if (record(processes) && Array.isArray(edge.via_process_guids)) {
      for (const guid of edge.via_process_guids) {
        const entry = typeof guid === 'string' ? processes[guid] : undefined;
        const name = record(entry) && entityName(entry);
        if (name) names.push(name);
      }
    }
    connections.push({ source, target, processes: distinct(names) });
  }
  return {
    roots: distinct(roots), direction, nodes: [...assets.values()], edges: combineEdges(connections),
    ...(raw.has_more !== false && typeof offset === 'number' && Number.isSafeInteger(offset) && offset > 0
      ? { nextOffset: offset } : {}),
  };
}

export function mergeLineage(base: LineageData, page: LineageData): LineageData {
  const assets = new Map(base.nodes.map((node) => [node.guid, node]));
  for (const node of page.nodes) {
    if (!assets.has(node.guid)) assets.set(node.guid, node);
  }
  return { ...base, nodes: [...assets.values()], edges: combineEdges([...base.edges, ...page.edges]) };
}

/** Reachability from the original roots. A shared child or cycle is visited once. */
export function inDirection(graph: LineageData, direction: LineageData['direction']): LineageData {
  if (direction === 'BOTH') return graph;
  const neighbors = new Map<string, string[]>();
  for (const { source, target } of graph.edges) {
    const [from, to] = direction === 'UPSTREAM' ? [target, source] : [source, target];
    const group = neighbors.get(from) ?? [];
    group.push(to);
    neighbors.set(from, group);
  }
  const found = new Set(graph.roots);
  for (const guid of found) {
    for (const neighbor of neighbors.get(guid) ?? []) found.add(neighbor);
  }
  return {
    ...graph, direction,
    nodes: graph.nodes.filter(({ guid }) => found.has(guid)),
    edges: graph.edges.filter(({ source, target }) => found.has(source) && found.has(target)),
  };
}
