# Data lineage in chat

## Connect an agent

1. Configure an approved [Atlan MCP connection](https://docs.atlan.com/product/capabilities/atlan-ai/how-tos/remote-mcp-overview) in [Template Agent](https://github.com/redhat-data-and-ai/template-agent). Use the existing per-user OAuth flow. Grant the traversal tool only to the agents that need it. A server alias or configured tool prefix is supported.
2. Enable `features.mcp_apps_enabled` or set `FEATURE_MCP_APPS_ENABLED=true` on the UI. No catalog token belongs in the UI settings.
3. For server-supplied widgets, run the stateless sandbox below. A deployment without the sandbox can still show validated structured graphs.
4. Sign in and ask the agent to show immediate upstream or downstream dependencies of a dataset you can access. A delegated result appears next to its parent task. Remote background agents have a separate result protocol.

## Serve MCP Apps on a separate origin

Use an HTTPS hostname that receives no chat cookies and serves only the two sandbox proxy assets. Use host-only session cookies. Do not share the sandbox origin with other applications. The chat server accepts an exact origin in `MCP_APPS_SANDBOX_ORIGIN`. The sandbox accepts a single embedding origin in `MCP_APPS_HOST_ORIGIN`. Each value is a scheme, host and optional port, with no wildcard or path. Plain HTTP is available on loopback for development.

After `npm ci` and `npm run build`, run the proxy separately from the UI. For example, when the UI is opened as `http://localhost:8080`, run this in another terminal.

```sh
MCP_APPS_HOST_ORIGIN=http://localhost:8080 SANDBOX_PORT=18081 node dist/server/sandbox.js
```

Start the UI with its usual agent, cookie and authentication configuration, adding `MCP_APPS_SANDBOX_ORIGIN=http://127.0.0.1:18081`. The hostname difference matters because cookies can span ports. The proxy binds to 127.0.0.1 unless `SANDBOX_BIND_HOST` is set. The UI accepts `UI_BIND_HOST` for local testing. Use a dedicated TLS endpoint and pass the external origins when running behind reverse proxies.

## Result contract

The UI recognizes `traverse_lineage_tool` and `traverse_lineage`. Direct tool messages carry `mcpApp` or `artifact.lineage`. In-process delegation uses `artifact.mcp_apps` on the successful task result, keyed by each child tool call ID. The UI preserves the ordinary response for errors, rejected approvals, unsupported results and text.

A valid `ui://` resource with MIME type `text/html;profile=mcp-app` is loaded through the host's agent proxy. The host checks the resource and watches for initialization. If the read fails, validation fails, or initialization times out after 15 seconds, the viewer tries the structured graph in the same result. The widget can request the originating traversal, ask to change display mode and request confirmed links. It cannot send chat turns, write model context, list arbitrary resources or request unrelated tools through this host.

The native graph uses `result.structuredContent` or its `lineage` field. Atlan returns `base_entity_guid`, `guid_entity_map` and `relations`. Each relation links `from_entity_id` to `to_entity_id`. The viewer resolves asset and process names from their attributes and never displays process SQL in tooltips. When `has_more` is true and no explicit next offset is supplied, the next offset advances by the number of relations received.

The viewer also accepts an explicit node and edge list. This example uses synthetic assets.

```json
{
  "roots": ["a"],
  "direction": "DOWNSTREAM",
  "nodes": [
    {"guid": "a", "name": "Orders", "typeName": "Table", "databaseName": "Sales", "schemaName": "Shop"},
    {"guid": "b", "name": "Report", "typeName": "View"}
  ],
  "edges": [{"source": "a", "target": "b", "via_process_guids": ["p"]}],
  "process_map": {"p": {"name": "Aggregate orders"}}
}
```

Edges point from source to consumer for both directions. Multiple roots, cycles, shared assets and parallel processes are supported. The renderer accepts any asset type. It uses explicit graph identifiers and never infers dependencies from prose or search results. Pagination follows a positive, advancing `next_offset` for a single root and direction.

The agent supplies an opaque `lineageScope` for permitted reads. The host passes it beside `arguments` through the existing tools proxy. It is never part of widget input or MCP tool arguments. Further reads require current tool visibility and agent authorization. For a read-only result, changed permissions, or a policy requiring chat approval, request another traversal in chat. Expansions are local to the viewer. Reopening a conversation restores the original tool result.

## Test locally with synthetic data

```sh
npm ci
npm run build
npx playwright install --only-shell chromium
npm run test:run -- lineage isolated-sandbox McpAppHost SubAgentIndicator
npm run test:e2e -- e2e/mcp/lineage.spec.ts --workers=1
```

The browser suite starts a local synthetic agent, real UI server and separate sandbox. It exercises the streaming translator, proxy, conversation replay, scoped reads, keyboard navigation, narrow screens, fullscreen, failed reads and widget fallback. It needs no catalog credentials or model provider.

For a manual demo start these three commands in separate terminals, using a fresh local cookie secret.

```sh
LINEAGE_AGENT_PORT=19998 node e2e/helpers/lineage-agent.mjs
MCP_APPS_HOST_ORIGIN=http://localhost:18082 SANDBOX_PORT=18083 node dist/server/sandbox.js
ENVIRONMENT=test UI_BIND_HOST=127.0.0.1 PORT=18082 AUTH_ENABLED=false FEATURE_MCP_APPS_ENABLED=true AGENT_HOST=http://127.0.0.1:19998 MCP_APPS_SANDBOX_ORIGIN=http://127.0.0.1:18083 COOKIE_SIGN="$(openssl rand -hex 32)" node dist/server/index.js
```

Open [the synthetic conversation](http://localhost:18082/chat/00000000-0000-4000-8000-000000000001). Try `delegated`, `multiple`, `upstream`, `widget`, `fallback`, `readonly`, `denied` or `malformed`. The synthetic widget exercises the protocol. It does not contain Atlan's application code or use a live account.
