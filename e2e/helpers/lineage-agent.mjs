/**
 * Local, synthetic LangGraph agent for the real Fastify proxy. No model or network
 * credentials are used. Run with "node e2e/helpers/lineage-agent.mjs" and point
 * the UI's AGENT_HOST at http://127.0.0.1:19999. State is lost on exit.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const widget = readFileSync(new URL('../fixtures/lineage-widget.html', import.meta.url), 'utf8');
const resourceUri = 'ui://atlan/lineage.html';
const toolName = 'traverse_lineage_tool';
const lineageScope = 'test-read-scope';
const resource = { uri: resourceUri, name: 'Lineage', mimeType: 'text/html;profile=mcp-app' };
const tool = {
  name: toolName,
  _meta: { ui: { resourceUri, visibility: ['model', 'app'] } },
  annotations: { readOnlyHint: true },
  inputSchema: {
    type: 'object',
    properties: {
      guids: { type: 'array', items: { type: 'string' } },
      direction: { type: 'string', enum: ['UPSTREAM', 'DOWNSTREAM'] },
      offset: { type: 'integer', minimum: 0 },
    },
    required: ['guids', 'direction'],
  },
};

function asset(guid, name, typeName, databaseName, schemaName, connectorName = 'Snowflake') {
  return {
    guid, name, typeName, databaseName, schemaName, connectorName,
    qualifiedName: [databaseName, schemaName, name].join('.'),
    url: `https://example.atlan.com/assets/${guid}`,
  };
}

const catalog = [
  asset('a', 'Orders', 'Table', 'SALES', 'MARTS'),
  asset('b', 'Report', 'View', 'FINANCE', 'REPORTING'),
  asset('c', 'Order metrics', 'DbtModel', 'COMMERCE', 'ANALYTICS', 'dbt'),
  asset('d', 'Daily orders', 'Table', 'SALES', 'SNAPSHOTS'),
  asset('e', 'Monthly forecast', 'Table', 'FINANCE', 'PLANNING'),
  asset('f', 'Fulfillment trends', 'View', 'LOGISTICS', 'OPERATIONS'),
  asset('g', 'Executive overview', 'TableauDashboard', 'REVENUE', 'INSIGHTS', 'Tableau'),
  asset('h', 'Order events', 'Table', 'RAW', 'CHECKOUT'),
  asset('i', 'Customer accounts', 'View', 'CRM', 'ACCOUNTS'),
  asset('j', 'Order items', 'DbtModel', 'STAGING', 'CHECKOUT', 'dbt'),
];

const relationships = [
  ['a', 'b', 'Aggregate orders'], ['a', 'c', 'Calculate metrics'], ['a', 'd', 'Daily snapshot'],
  ['a', 'e', 'Forecast demand'], ['a', 'f', 'Measure fulfillment'], ['b', 'g', 'Refresh report'],
  ['h', 'a', 'Deduplicate events'], ['i', 'a', 'Join accounts'], ['j', 'a', 'Group line items'],
];

function result({ guids: [guid], direction, offset = 0 }) {
  const upstream = direction === 'UPSTREAM';
  const all = relationships.filter(([from, to]) => (upstream ? to : from) === guid);
  const page = all.slice(offset, offset + 3);
  const ids = new Set([guid]);
  const process_map = {};
  const edges = page.map(([source, target, name]) => {
    ids.add(source);
    ids.add(target);
    const id = `process-${source}-${target}`;
    process_map[id] = { name };
    return { source, target, via_process_guids: [id] };
  });
  const has_more = all.length > offset + page.length;
  return {
    content: [],
    structuredContent: {
      roots: [guid], direction, nodes: catalog.filter(node => ids.has(node.guid)), edges,
      process_map, has_more, ...(has_more ? { next_offset: offset + page.length } : {}),
    },
  };
}

function descriptor(direction, mode) {
  const args = { guids: ['a'], direction };
  const app = {
    toolCallId: randomUUID(), server: 'atlan', toolName, arguments: args, lineageScope,
    result: result(args),
  };
  if (mode === 'widget' || mode === 'fallback') {
    app.resourceUri = mode === 'widget' ? resourceUri : 'ui://atlan/invalid.html';
    app.visibility = ['model', 'app'];
  }
  if (mode === 'fallback') {
    const { nodes, edges, process_map, has_more } = app.result.structuredContent;
    app.result.structuredContent = {
      base_entity_guid: args.guids[0], direction, has_more, size: edges.length, error: null,
      guid_entity_map: Object.fromEntries(nodes.map(({ guid, typeName, url, ...attributes }) =>
        [guid, { guid, typeName, url, attributes }])),
      relations: edges.map(({ source, target, via_process_guids }) =>
        ({ from_entity_id: source, to_entity_id: target, via_process_guids })),
      process_map: Object.fromEntries(Object.entries(process_map).map(([guid, attributes]) =>
        [guid, { guid, typeName: 'Process', attributes }])),
    };
  }
  return app;
}

function turn(prompt) {
  const mode = /\b(widget|fallback|multiple|delegated|denied|sibling|malformed|readonly)\b/i.exec(prompt)?.[1].toLowerCase();
  const upstream = /\bupstream\b/i.test(prompt);
  const app = descriptor(upstream ? 'UPSTREAM' : 'DOWNSTREAM', mode);
  const delegated = mode === 'delegated' || mode === 'multiple';
  const call = {
    id: delegated ? randomUUID() : app.toolCallId,
    name: delegated ? 'task' : toolName,
    args: delegated ? { subagent_type: 'analyst', description: 'Trace Orders in the catalog' } : app.arguments,
    type: 'tool_call',
  };
  let content = upstream
    ? 'Orders combines order events, customer accounts and order items.'
    : 'Orders feeds reporting, analytics and daily snapshots. Expand Report to follow the data into the executive dashboard.';
  const response = {
    id: randomUUID(), type: 'tool', name: call.name, tool_call_id: call.id,
    status: 'success', content: 'Catalog traversal complete.',
  };
  if (mode === 'sibling') {
    call.name = response.name = 'search_assets_tool';
    response.artifact = { structured_content: app.result.structuredContent };
    content = 'Catalog search found Orders.';
  } else if (mode === 'denied') {
    response.status = 'error';
    response.artifact = { lineage: app };
    response.content = content = 'Access denied for this lineage request.';
  } else if (mode === 'malformed') {
    app.result.structuredContent = { nodes: 'missing', edges: [] };
    response.artifact = { lineage: app };
    content = 'The catalog could not return a complete graph.';
  } else if (delegated) {
    // A non-lineage sibling carries the same shape and must not acquire a viewer.
    const apps = [app, { ...app, toolCallId: randomUUID(), toolName: 'search_assets_tool' }];
    if (mode === 'multiple') {
      apps.push(descriptor('UPSTREAM'));
      content = 'The analyst returned two views of Orders, one downstream and one upstream.';
    }
    response.artifact = { mcp_apps: apps };
  } else if (app.resourceUri) {
    response.mcpApp = app;
    content = 'The catalog returned the downstream dependencies of Orders.';
  } else {
    if (mode === 'readonly') delete app.lineageScope;
    response.artifact = { lineage: app };
  }
  return [
    { id: randomUUID(), type: 'human', content: prompt },
    { id: randomUUID(), type: 'ai', content: '', tool_calls: [call] },
    response,
    { id: randomUUID(), type: 'ai', content: content + ' (Synthetic data)' },
  ];
}

function stream(res, [, call, response, answer]) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
  const emit = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  emit('metadata', { run_id: randomUUID() });
  emit('updates', { model: { messages: [call] } });
  emit('updates', { tools: { messages: [response] } });
  // The same result can be present in both stream modes. Only one viewer should mount.
  emit('messages/complete', [response]);
  emit('messages/partial', [{ ...answer, content: answer.content.slice(0, 8) }]);
  emit('messages/complete', [answer]);
  emit('end', {});
  res.end();
}

export function createLineageAgent({ seed = false } = {}) {
  const threads = new Map();
  if (seed) threads.set('00000000-0000-4000-8000-000000000001', turn('Show downstream lineage for Orders'));
  return createServer(async (req, res) => {
    const path = req.url.split('?')[0];
    const json = (data, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(data));
    };
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 65536) return json({ error: 'Request too large' }, 413);
    }
    let body;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return json({ error: 'Invalid JSON' }, 400);
    }
    if (path === '/health') return json({ status: 'healthy' });
    if (path === '/info') return json({ name: 'Catalog demo' });
    if (path === '/projects') return json({ projects: [] });
    if (path.startsWith('/feedback/')) return json({ feedback: [] });
    if (path === '/mcp/oauth/connections') return json({ connections: [] });
    if (path === '/config/agent-structure') {
      return json({
        name: 'Catalog demo', orchestrator: { name: 'Catalog demo', mcps: ['atlan'] },
        mcp_servers: { atlan: { display_name: 'Synthetic catalog' } }, skills: {}, subagents: {},
      });
    }
    if (path === '/threads') return json({ thread_id: body.threadId });
    if (path === '/threads/search') {
      return json([...threads].map(([thread_id, items]) => ({
        thread_id, metadata: { thread_name: items[0].content.slice(0, 60) }, updated_at: new Date().toISOString(),
      })));
    }
    const [, id, action] = path.match(/^\/threads\/([^/]+)(?:\/(.+))?$/) ?? [];
    if (id) {
      const messages = threads.get(id) ?? [];
      if (action === 'runs/stream') {
        const next = turn(String(body.input?.messages?.[0]?.content ?? ''));
        threads.set(id, messages.concat(next).slice(-40));
        if (threads.size > 32) threads.delete(threads.keys().next().value);
        return stream(res, next);
      }
      if (action === 'state') return json({ values: { messages }, tasks: [], next: [] });
      if (action === 'runs') return json([]);
      if (req.method === 'DELETE') threads.delete(id);
      return json({ thread_id: id, status: 'idle' });
    }
    if (path === '/mcp/atlan/tools/list') return json({ tools: [tool] });
    if (path === '/mcp/atlan/resources/list') return json({ resources: [resource] });
    if (path === '/mcp/atlan/resources/read') {
      const entry = body.uri === resourceUri ? { ...resource, text: widget }
        : { uri: body.uri, mimeType: 'text/plain', text: 'Unsupported app format' };
      return json({ contents: [entry] });
    }
    if (path === '/mcp/atlan/tools/call') {
      if (body.name !== toolName || !body.arguments?.guids?.length) return json({ error: 'Invalid call' }, 400);
      if (body.lineageScope !== lineageScope || body.arguments.guids[0] === 'd') {
        return json({ error: 'Expansion denied' }, 403);
      }
      return json(result(body.arguments));
    }
    return json({ error: 'Unknown mock endpoint' }, 404);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.LINEAGE_AGENT_PORT || 19999);
  createLineageAgent({ seed: true }).listen(port, '127.0.0.1', () => {
    console.log(`Synthetic agent listening on http://127.0.0.1:${port}`);
  });
}
