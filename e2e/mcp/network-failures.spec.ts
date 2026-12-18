import { test, expect } from '@playwright/test';
import { mountConfig } from '../helpers/config-mount';
import { SettingsPage } from '../page-objects/SettingsPage';
import {
  abortAllMcpCalls,
  mockMcpConnections,
  mockMcpConnectionsFailure,
  rowsForInteractiveAuthModes,
} from '../helpers/mcp-oauth-mock';

/**
 * TC-INT-03 — connection timeouts, retries and network drops (RHITAIF-1478).
 *
 * Scope boundary, stated so nobody reads more into these than they prove:
 * Playwright intercepts at the browser network layer, so these cover the UI's
 * response to a failing MCP call. They cannot reach the **agent's** own retry
 * policy (`max_attempts = 2`, `TimeoutError` only, per-server timeout from
 * `mcp.json`). That half is covered on the Python side in
 * `template-agent/tests/integration/mcp/test_timeout_and_retry.py`.
 *
 * CI note: `playwright.config.ts` sets `retries: 2`. Every route handler here
 * is registered for all calls rather than one-shot, so a retried run sees the
 * same failure instead of passing by accident on the second attempt.
 */

test.describe('MCP network interruption and timeout handling', () => {
  test.beforeEach(async ({ page }) => {
    await mountConfig(page, { title: 'MCP Network' });
  });

  test('a dropped connection shows an error rather than an endless spinner', async ({
    page,
  }) => {
    await abortAllMcpCalls(page);

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.locator('p.text-destructive')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('status')).toHaveCount(0);
  });

  test('a dropped connection offers a way to recover', async ({ page }) => {
    await abortAllMcpCalls(page);

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByRole('button', { name: /retry/i })).toBeVisible({
      timeout: 15_000,
    });
  });

  test('Retry re-issues the request and recovers once the backend returns', async ({
    page,
  }) => {
    // Fail while the flag is set, then clear it and press Retry. A simple
    // "first call fails" counter is not reliable here: the panel can issue
    // more than one load before the user ever sees it, so the failure would
    // be consumed before Retry is reachable.
    let failing = true;
    let calls = 0;
    await page.route('**/api/proxy/agent/mcp/oauth/connections', (route) => {
      calls += 1;
      if (failing) {
        return route.fulfill({ status: 503, contentType: 'text/plain', body: 'unavailable' });
      }
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connections: rowsForInteractiveAuthModes(true) }),
      });
    });

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByRole('button', { name: /retry/i })).toBeVisible();
    const callsBeforeRetry = calls;

    failing = false;
    await page.getByRole('button', { name: /retry/i }).click();

    await expect(page.getByText('OAuth Service')).toBeVisible();
    // The earlier failure must not linger beside the recovered rows.
    await expect(page.locator('p.text-destructive')).toHaveCount(0);
    expect(calls).toBeGreaterThan(callsBeforeRetry);
  });

  test('a slow backend keeps the loading state until it answers', async ({ page }) => {
    await page.route('**/api/proxy/agent/mcp/oauth/connections', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ connections: rowsForInteractiveAuthModes(true) }),
      });
    });

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(page.getByRole('status')).toBeVisible();
    await expect(page.getByText('OAuth Service')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole('status')).toHaveCount(0);
  });

  test('a gateway timeout is reported, not swallowed', async ({ page }) => {
    await mockMcpConnectionsFailure(page, 504, 'upstream timed out');

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    await expect(
      page.locator('p.text-destructive', { hasText: 'upstream timed out' }),
    ).toBeVisible();
  });

  test('a mid-flight failure on connect leaves the list usable', async ({ page }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(false));
    let connectAttempts = 0;
    await page.route('**/api/proxy/agent/mcp/*/connect', (route) => {
      connectAttempts += 1;
      return route.abort('connectionfailed');
    });

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');
    const connect = page.getByRole('button', { name: /authenticate|connect/i }).first();
    await connect.click();

    // The error surfaces and the rows stay on screen, so the user can retry
    // rather than being dropped back to an empty panel.
    await expect(page.locator('p.text-destructive')).toBeVisible();
    await expect(page.getByText('OAuth Service')).toBeVisible();

    // Usable means the button is still there, enabled, and a second click
    // sends another connect request.
    await expect(connect).toBeEnabled();
    await connect.click();
    await expect.poll(() => connectAttempts).toBe(2);
  });

  test('malformed JSON from the backend does not blank the page', async ({ page }) => {
    await page.route('**/api/proxy/agent/mcp/oauth/connections', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: '{"connections": [ truncated',
      }),
    );

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    // Wait for the parse failure to surface first. The Settings heading is
    // already on screen before the response is read, so asserting it alone
    // would pass even if the malformed body were never parsed.
    await expect(page.locator('p.text-destructive')).toBeVisible();

    // Having handled it, the settings shell must still be standing.
    await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
  });
});
