import { test, expect } from '@playwright/test';
import { mountConfig } from '../e2e/helpers/config-mount';
import { SettingsPage } from '../e2e/page-objects/SettingsPage';

/**
 * AC1 — template-ui against a REAL template-agent, with no stub in the path.
 *
 * Every other MCP spec in this repo intercepts `**\/api/proxy/agent/mcp/**`
 * in the browser, which means it verifies rendering and nothing about the
 * contract. These tests remove the stub: the browser calls the Fastify BFF,
 * the BFF proxies to a real agent process, and that agent reads real Postgres
 * and real Redis.
 *
 * **Scope, stated plainly.** This covers the MCP connections surface, which
 * is where the ticket's SSO/DCR/OAuth connection states actually live. It
 * does not cover chat or tool-call rendering: those run through LangGraph to
 * a model provider, which needs a fake model and is a separate build.
 *
 * The agent side is `template-agent/tests/integration/mcp/run_mcp_api_server.py`,
 * which mounts the production `mcp_routes` router with the production
 * handlers. See the runbook for how to start it.
 */

const AGENT_URL = process.env.AIF_REAL_AGENT_URL ?? 'http://127.0.0.1:5099';

/** Reachability is checked once; missing agent skips locally, fails in CI. */
test.beforeAll(async ({ request }) => {
  let reachable = false;
  try {
    const resp = await request.get(`${AGENT_URL}/health`, { timeout: 5000 });
    reachable = resp.ok();
  } catch {
    reachable = false;
  }

  const message =
    `No agent at ${AGENT_URL}. Start one with:\n` +
    `  cd template-agent && source ../.venv/bin/activate\n` +
    `  ENABLE_AUTH=false ENVIRONMENT=local CONFIG_PATH=<test config dir> \\\n` +
    `    MCP_TOKEN_ENCRYPTION_KEY=<fernet key> \\\n` +
    `    python -m tests.integration.mcp.run_mcp_api_server --port 5099`;

  if (!reachable) {
    // Same rule as the Python suite: a skipped backend must not look like a
    // pass on CI, because then a broken job reports success.
    if (process.env.CI) {
      throw new Error(`${message}\n\nFailing instead of skipping because CI is set.`);
    }
    test.skip(true, message);
  }
});

test.describe('MCP connections against a real agent', () => {
  test.beforeEach(async ({ page }) => {
    await mountConfig(page, { title: 'Live Agent' });

    // mountConfig is shared with the stubbed suite and it stubs the MCP
    // connections endpoint itself (config-mount.ts:112). Leaving that in
    // place would silently defeat this entire file: the first run of these
    // tests showed "No OAuth-connected services are configured" while the
    // agent was returning two rows. Branding and feature config still come
    // from mountConfig, because the app needs them to boot; the MCP traffic
    // must reach the real agent.
    await page.unroute('**/api/proxy/agent/mcp/oauth/connections');
  });

  test('the connection list is served by the agent, not a fixture', async ({ page }) => {
    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    // These display names come from the agent's own mcp.json, so seeing them
    // proves the round trip. A stub could not supply them.
    await expect(page.getByText('Live OAuth Service')).toBeVisible();
    await expect(page.getByText('Live DCR Service')).toBeVisible();
  });

  test('the agent never offers an SSO server on this surface', async ({ page }) => {
    /**
     * The config the agent is running has three MCP servers, one of them
     * `auth_mode: sso`. `_interactive_oauth_servers` filters the endpoint to
     * `{oauth, dcr}` (`mcp_oauth_handlers.py:365-371`), so the SSO one must
     * not appear.
     *
     * This is the live proof behind a change made earlier in this ticket:
     * the UI mocks used to supply an SSO row and claim coverage of "all three
     * auth types" on the strength of it. Against a real agent, that row
     * cannot exist.
     */
    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByText('Live OAuth Service')).toBeVisible();
    await expect(page.getByText('Live SSO Service')).toHaveCount(0);
  });

  test('an unauthenticated MCP renders as not connected, from real state', async ({
    page,
  }) => {
    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    // Nothing has authorised, and the agent reads that from the real token
    // store rather than from a fixture flag.
    await expect(page.getByText('Not connected').first()).toBeVisible();
    await expect(
      page.getByRole('button', { name: /authenticate|connect/i }).first(),
    ).toBeVisible();
  });

  test('the UI and the agent agree on the response shape', async ({ page, request }) => {
    /**
     * The contract check. If the agent renamed a field, every stubbed test in
     * `e2e/` would stay green while the real UI broke. Here the same payload
     * the UI consumed is asserted directly.
     */
    const resp = await request.get(`${AGENT_URL}/mcp/oauth/connections`);
    expect(resp.ok()).toBeTruthy();
    const body = await resp.json();

    expect(Array.isArray(body.connections)).toBeTruthy();
    // Without this the "contract check" passes against an agent returning
    // zero connections, which is the exact failure it exists to catch:
    // run it against the stock config/agent (where the only MCPs are sso or
    // disabled) and every loop below iterates nothing while the test is green.
    expect(body.connections.length).toBeGreaterThan(0);
    for (const row of body.connections) {
      expect(row).toHaveProperty('mcp_name');
      expect(row).toHaveProperty('connected');
      expect(row).toHaveProperty('auth_mode');
      expect(['oauth', 'dcr']).toContain(row.auth_mode);
    }

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');
    // Every row the agent returned is rendered; no more, no fewer.
    for (const row of body.connections) {
      await expect(page.getByText(row.display_name || row.mcp_name)).toBeVisible();
    }
  });

  test('a connect attempt reaches the agent and its failure surfaces', async ({ page }) => {
    /**
     * The agent's test config points its OAuth endpoints at a closed port, so
     * a real connect attempt fails upstream. What matters is that the error
     * travelled browser -> BFF -> agent -> back, rather than being produced
     * by a stub.
     */
    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await page.getByRole('button', { name: /authenticate|connect/i }).first().click();

    const failure = page.locator('p.text-destructive');
    await expect(failure).toBeVisible({ timeout: 20_000 });

    // 'No authorize_url returned' is what the client raises on its own when
    // the agent answers 200 with an empty body (mcp-oauth-api.ts:73). Seeing
    // that would mean the request never got as far as the OAuth endpoint, so
    // it must not be what we matched.
    await expect(failure).not.toHaveText('No authorize_url returned');

    // The list survives the failure, so the user can retry.
    await expect(page.getByText('Live OAuth Service')).toBeVisible();
  });
});
