import { test, expect } from '@playwright/test';
import { mountConfig } from '../helpers/config-mount';
import { SettingsPage } from '../page-objects/SettingsPage';
import {
  mockMcpConnections,
  mockProjects,
  rowsForInteractiveAuthModes,
} from '../helpers/mcp-oauth-mock';
import {
  AGENT_CONTRACT_KEYS,
  RECORDED_CONNECTIONS,
  expectMatchesAgentContract,
} from '../fixtures/recorded-mcp-connections';

/**
 * Keeps the recorded fixture honest, with no agent required.
 *
 * The problem this solves: `e2e-live/` proves the UI and the agent agree,
 * but it only runs when a developer has an agent on :5099, so it runs on one
 * machine and in no CI job. Everything else in `e2e/` runs everywhere but
 * against payloads that could drift from the API without anyone noticing,
 * which has happened twice.
 *
 * The chain that closes it:
 *
 *   agent CI  test_connections_route.py pins envelope, keys, types, filter
 *      |      (real HTTP, real Postgres, real Redis — runs in the agent job)
 *      v
 *   recording  captured from a running agent, committed
 *      |
 *      v
 *   this file  asserts the recording still matches those rules, and that
 *              the UI renders it — in CI, with no agent
 *
 * So a shape change on the agent side fails its own CI job, and a stale
 * recording on this side fails here.
 */

test.describe('Recorded agent contract', () => {
  test.beforeEach(async ({ page }) => {
    await mountConfig(page, { title: 'Recorded Contract' });
    await mockProjects(page);
  });

  test('the recording still matches what the agent CI test pins', async () => {
    // No browser work: this is a pure check of the committed payload against
    // the producer's contract. It is the test that would have caught the
    // fake `sso` row and the missing `description`.
    expect(RECORDED_CONNECTIONS.length).toBeGreaterThan(0);
    expectMatchesAgentContract(RECORDED_CONNECTIONS, expect as never);
  });

  test('every key the agent guarantees is present on every recorded row', async () => {
    for (const row of RECORDED_CONNECTIONS) {
      for (const key of AGENT_CONTRACT_KEYS) {
        expect(Object.keys(row)).toContain(key);
      }
    }
  });

  test('the recording carries no auth mode the endpoint cannot return', async () => {
    // `_interactive_oauth_servers` filters to {oauth, dcr}. A fixture row
    // outside that set is unreachable in production, which is exactly the
    // defect that let eight tests claim "all three auth types".
    for (const row of RECORDED_CONNECTIONS) {
      expect(['oauth', 'dcr']).toContain(row.auth_mode);
    }
  });

  test('the UI renders every row the recording contains', async ({ page }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(false));

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    for (const row of RECORDED_CONNECTIONS) {
      await expect(page.getByText(row.display_name as string, { exact: true })).toBeVisible();
    }
  });

  test('a connected recording renders as Connected for every row', async ({ page }) => {
    await mockMcpConnections(page, rowsForInteractiveAuthModes(true));

    const settings = new SettingsPage(page);
    await settings.goto();
    await settings.selectTab('MCP OAuth');

    const connected = page.getByText('Connected', { exact: true });
    await expect(connected).toHaveCount(RECORDED_CONNECTIONS.length);
  });
});
