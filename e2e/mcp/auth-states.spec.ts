import { test, expect } from '@playwright/test';
import { mountConfig } from '../helpers/config-mount';
import { SettingsPage } from '../page-objects/SettingsPage';
import {
  mockMcpConnections,
  mockMcpConnectionsFailure,
  mockMcpConnectionsHanging,
  mockProjects,
  mockMcpConnectFailure,
  rowsForInteractiveAuthModes,
} from '../helpers/mcp-oauth-mock';

/**
 * TC-INT-01 — MCP connection states in template-ui (RHITAIF-1478).
 *
 * Covers `oauth` and `dcr` only, which is every mode this page can show:
 * `/mcp/oauth/connections` filters to those two
 * (`mcp_oauth_handlers.py:365-371`). SSO never appears here, so the
 * ticket's "across all 3 auth types" is not achievable on this surface
 * and is covered agent-side instead.
 *
 * The ticket names four states: Connecting, Connected, Auth Required, Error.
 * How the current UI actually renders them, verified against
 * `OAuthConnections.tsx` rather than assumed:
 *
 *   Connected      per-row text "Connected"
 *   Auth Required  per-row text "Not connected" plus an Authenticate button
 *   Connecting     per-row button spinner driven by `busyMcp`, and a
 *                  page-level "Loading OAuth connections…" while the list
 *                  is in flight. There is no per-row "Connecting" label.
 *   Error          page-level destructive text plus a Retry button. There is
 *                  no per-row error state.
 *
 * The two deviations from the ticket's wording (Connecting is a spinner, not
 * a label; Error is page-level, not per-row) are recorded in the runbook.
 * These tests pin what exists.
 */

test.describe('MCP connection states', () => {
  test.beforeEach(async ({ page }) => {
    await mountConfig(page, { title: 'MCP States' });
    // Removes the always-on "Failed to load projects" danger toast, which
    // otherwise satisfies any danger-alert assertion in this file.
    await mockProjects(page);
  });

  // ── Connected ──────────────────────────────────────────────────────────

  test('shows Connected for an authorized MCP in each mode this page can show', async ({ page }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(true));

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    for (const name of ['OAuth Service', 'DCR Service']) {
      const row = page.getByText(name).locator('xpath=ancestor::*[self::li or self::div][1]');
      await expect(row.getByText('Connected', { exact: true })).toBeVisible();
    }
  });

  // ── Auth Required ──────────────────────────────────────────────────────

  test('shows Not connected plus an Authenticate action when authorization is needed', async ({
    page,
  }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(false));

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByText('Not connected').first()).toBeVisible();
    await expect(
      page.getByRole('button', { name: /authenticate|connect/i }).first(),
    ).toBeVisible();
  });

  test('each connection renders its own row with its auth mode label', async ({ page }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(false));

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByText('OAuth Service')).toBeVisible();
    await expect(page.getByText('DCR Service')).toBeVisible();
    // Assert the auth_mode badge itself, not the display name.
    // `exact: false` is a case-insensitive SUBSTRING match, so `getByText('dcr')`
    // matched the display name "DCR Service" and the test stayed green with the
    // mode flipped to oauth. Proven twice: once by a Chromium locator probe and
    // once by flipping the fixture. `exact: true` matches the badge text node
    // (OAuthConnections.tsx:229) and nothing else.
    await expect(page.getByText('dcr', { exact: true })).toBeVisible();
    await expect(page.getByText('oauth', { exact: true })).toBeVisible();
  });

  // ── Connecting ─────────────────────────────────────────────────────────

  test('shows a loading state while the connection list is in flight', async ({ page }) => {
    const gate = mockMcpConnectionsHanging(page);

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByRole('status')).toBeVisible();
    await expect(page.getByText(/loading oauth connections/i)).toBeVisible();

    gate.release();
    await expect(page.getByRole('status')).toBeHidden({ timeout: 10_000 });
  });

  test('the Authenticate button enters a busy state once clicked', async ({ page, context }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(false));
    // Resolve slowly so the busy state is observable rather than a flicker.
    await page.route('**/api/proxy/agent/mcp/*/connect', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ authorize_url: 'http://idp.test.local/authorize' }),
      });
    });
    // The component opens the IdP in a popup; swallow it.
    await context.route('http://idp.test.local/**', (route) =>
      route.fulfill({ status: 200, contentType: 'text/html', body: '<html></html>' }),
    );

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    const button = page.getByRole('button', { name: /authenticate|connect/i }).first();
    await button.click();

    // PatternFly's `isLoading` renders a spinner but does NOT set `disabled`,
    // so the Connecting state is the spinner, and the button stays clickable.
    // That double-submit exposure is recorded in the runbook; this test pins
    // the spinner, which is what the state actually is.
    await expect(button.locator('.pf-v6-c-spinner, [role="progressbar"]')).toBeVisible();
  });

  // ── Error ──────────────────────────────────────────────────────────────

  test('shows an error and a Retry action when the list cannot be loaded', async ({ page }) => {
    await mockMcpConnectionsFailure(page, 500, 'upstream unavailable');

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    // Inline error only. `load()` calls setError and dispatches no toast
    // (OAuthConnections.tsx:45-56), unlike the connect path below. An earlier
    // version of this test also asserted a danger-alert heading; that passed
    // against an unrelated projects toast, not against anything this test does.
    await expect(
      page.locator('p.text-destructive', { hasText: 'upstream unavailable' }),
    ).toBeVisible();
    await expect(page.getByRole('button', { name: /retry/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /danger alert/i })).toHaveCount(0);
  });

  test('surfaces a failed connect attempt instead of failing silently', async ({ page }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(false));
    await mockMcpConnectFailure(page, 502, 'MCP client registration failed');

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await page.getByRole('button', { name: /authenticate|connect/i }).first().click();

    // This path does dispatch a toast, titled with the error message itself
    // (OAuthConnections.tsx:127). Assert that exact title: a generic
    // "danger alert" match would be satisfied by any unrelated toast.
    await expect(
      page.locator('p.text-destructive', { hasText: 'MCP client registration failed' }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: /MCP client registration failed/i }),
    ).toBeVisible();
  });

  test('a 403 from a DCR connect is reported to the user', async ({ page }) => {
    // The agent returns 403 when MCP_DCR_ENABLED is false (mcp_routes.py:78-82).
    await mockMcpConnections(page, [
      { mcp_name: 'dcr-mcp', connected: false, auth_mode: 'dcr', display_name: 'DCR Service' },
    ]);
    await mockMcpConnectFailure(page, 403, 'DCR is disabled');

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await page.getByRole('button', { name: /authenticate|connect/i }).first().click();

    await expect(
      page.locator('p.text-destructive', { hasText: 'DCR is disabled' }),
    ).toBeVisible();
  });

  // ── Empty ──────────────────────────────────────────────────────────────

  test('shows an empty state when no OAuth MCPs are configured', async ({ page }) => {
    await mockMcpConnections(page, []);

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByText(/no oauth-connected services/i)).toBeVisible();
  });
});
