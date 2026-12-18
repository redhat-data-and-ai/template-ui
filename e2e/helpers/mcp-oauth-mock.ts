import type { Page, Route } from '@playwright/test';

import { recordedConnections } from '../fixtures/recorded-mcp-connections';

/**
 * Route stubs for the MCP OAuth endpoints, for RHITAIF-1478 (TC-INT-01..03).
 *
 * The browser never talks to the agent directly: a Fastify BFF proxies, so
 * every call lands on `/api/proxy/agent/mcp/...` (see
 * `src/frontend/lib/app-paths.ts`). `playwright.config.ts` already pins
 * `AGENT_HOST` to a dead port, so anything not stubbed here fails loudly
 * instead of silently reaching a real service.
 *
 * All handlers are written to survive Playwright's `retries: 2` under CI: no
 * handler fires only once, and per-call behaviour is driven by a mutable
 * counter the caller resets, not by one-shot route registration.
 */

export type AuthMode = 'sso' | 'oauth' | 'dcr';

/**
 * Mirrors `McpOAuthConnection` (`src/frontend/services/mcp-oauth-api.ts`).
 * Declared here only so a spec can build a deliberately malformed row; for
 * anything representing a real response use `recordedConnections()`, which
 * is typed against the production interface directly.
 */
export interface McpConnectionRow {
  mcp_name: string;
  connected: boolean;
  auth_mode?: AuthMode;
  display_name?: string;
  description?: string;
}

const AGENT_MCP = '**/api/proxy/agent/mcp/**';

/**
 * Stubs the projects list so its failure toast stops polluting assertions.
 *
 * `AppLayout` calls `useProjects` on every page, and on failure it dispatches
 * `Failed to load projects` as a **danger** toast (`useProjects.ts:36`).
 * `playwright.config.ts` pins `AGENT_HOST` to a dead port, so without this stub
 * that toast is always on screen, and any `getByRole('heading', {name: /danger
 * alert/i})` matches it regardless of what the test is actually exercising.
 *
 * Verified: before this stub existed, a "danger alert" assertion passed on the
 * success path, where the feature under test produced no error at all.
 */
export async function mockProjects(page: Page): Promise<void> {
  await page.route('**/api/proxy/agent/projects', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ projects: [] }),
    }),
  );
}

/** Serves a fixed list of connections for the settings page. */
export async function mockMcpConnections(
  page: Page,
  connections: McpConnectionRow[],
): Promise<void> {
  await page.route('**/api/proxy/agent/mcp/oauth/connections', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ connections }),
    }),
  );
}

/**
 * Makes the connections list fail, to drive the page-level error state.
 *
 * `status` is sent on every call, including Playwright's CI retries, so the
 * Retry button in the UI also sees a failure rather than succeeding by
 * accident on a second attempt.
 */
export async function mockMcpConnectionsFailure(
  page: Page,
  status = 500,
  body = 'upstream unavailable',
): Promise<void> {
  await page.route('**/api/proxy/agent/mcp/oauth/connections', (route) =>
    route.fulfill({ status, contentType: 'text/plain', body }),
  );
}

/**
 * Holds the connections response open until `release()` is called.
 *
 * Used for the Connecting state, which is otherwise too brief to observe.
 */
export function mockMcpConnectionsHanging(page: Page): { release: () => void } {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  void page.route('**/api/proxy/agent/mcp/oauth/connections', async (route: Route) => {
    await gate;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ connections: [] }),
    });
  });

  return { release: () => release() };
}

/** Stubs POST /mcp/{name}/connect, returning an authorize URL. */
export async function mockMcpConnect(
  page: Page,
  authorizeUrl = 'http://idp.test.local/authorize?state=x',
): Promise<void> {
  await page.route('**/api/proxy/agent/mcp/*/connect', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ authorize_url: authorizeUrl }),
    }),
  );
}

/** Stubs POST /mcp/{name}/connect failing, to drive the error path. */
export async function mockMcpConnectFailure(
  page: Page,
  status = 502,
  body = 'MCP client registration failed',
): Promise<void> {
  await page.route('**/api/proxy/agent/mcp/*/connect', (route) =>
    route.fulfill({ status, contentType: 'text/plain', body }),
  );
}

/** Stubs DELETE /mcp/{name}/disconnect. */
export async function mockMcpDisconnect(page: Page): Promise<void> {
  await page.route('**/api/proxy/agent/mcp/*/disconnect', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ mcp_name: 'x', connected: false }),
    }),
  );
}

/** Aborts every MCP call, simulating a dropped network. */
export async function abortAllMcpCalls(page: Page): Promise<void> {
  await page.route(AGENT_MCP, (route) => route.abort('connectionfailed'));
}

/**
 * Delays every MCP call by `ms`, simulating a slow upstream.
 *
 * Idempotent across CI retries: the delay is applied on every call rather
 * than being consumed by the first one.
 */
export async function delayAllMcpCalls(page: Page, ms: number): Promise<void> {
  await page.route(AGENT_MCP, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ connections: [] }),
    });
  });
}

/**
 * Rows for `mockMcpConnections`, taken from a **recorded** real agent
 * response rather than written by hand.
 *
 * See `e2e/fixtures/recorded-mcp-connections.ts` for why. Short version:
 * every hand-written version of this helper has drifted from the API, once
 * by supplying an `sso` row the endpoint cannot return and once by omitting
 * `description`. The recording cannot drift silently, because
 * `expectMatchesAgentContract` checks it against the keys the agent's own
 * CI test pins.
 */
export function rowsForInteractiveAuthModes(connected: boolean): McpConnectionRow[] {
  return recordedConnections(connected) as McpConnectionRow[];
}
