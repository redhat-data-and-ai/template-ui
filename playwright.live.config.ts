import { defineConfig, devices } from '@playwright/test';

/**
 * Live config: template-ui against a REAL template-agent (RHITAIF-1478, AC1).
 *
 * Every spec under `e2e/` stubs the agent at the browser network layer, and
 * `playwright.config.ts` pins `AGENT_HOST` to a dead port so that unstubbed
 * traffic fails loudly. That is the right default, and it means nothing in
 * `e2e/` can ever prove the UI and the agent agree on the wire format.
 *
 * This config is the other half. It points the Fastify BFF at a real agent
 * process, so the browser -> BFF -> agent -> Postgres/Redis path is exercised
 * end to end with no stub anywhere in it.
 *
 * **It is a separate config file on purpose.** Changing `AGENT_HOST` in
 * `playwright.config.ts` would reach all 66 existing specs, which depend on
 * that dead port to force their stubs. `testDir` here is `./e2e-live`, and the
 * default config's `testDir` is `./e2e`, so neither run collects the other.
 *
 * Start a template-agent on `AIF_REAL_AGENT_URL`, which defaults to
 * http://127.0.0.1:5099 (see below). Exporting `AGENT_HOST` has no effect
 * here: this file sets it *from* `AIF_REAL_AGENT_URL` for the server it
 * spawns. The agent needs Postgres and Redis reachable and an `mcp.json` with
 * at least one `"auth_mode": "oauth"` or `"dcr"` server; the agent repo's
 * `tests/integration/mcp/run_mcp_api_server.py --port 5099` gives exactly
 * that. Then:
 *
 *     npx playwright test --config playwright.live.config.ts
 *
 * Specs skip themselves with instructions when no agent is reachable, and
 * fail instead of skipping when CI is set.
 */

const AGENT_URL = process.env.AIF_REAL_AGENT_URL ?? 'http://127.0.0.1:5099';

export default defineConfig({
  testDir: './e2e-live',
  timeout: process.env.CI ? 60_000 : 30_000,
  expect: { timeout: process.env.CI ? 15_000 : 10_000 },
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  // No retries: a retry here would mask a real agent-side flake, which is
  // precisely what this suite exists to surface.
  retries: 0,
  workers: 1,
  reporter: 'line',
  use: {
    baseURL: 'http://localhost:18081',
    trace: 'on-first-retry',
  },
  projects: [{ name: 'chromium-live', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'node dist/server/index.js',
    url: 'http://localhost:18081',
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      // Mirrors playwright.config.ts except for AGENT_HOST, which is the
      // whole point of this file: a real agent, not the dead port.
      PORT: '18081',
      AUTH_ENABLED: 'false',
      ENVIRONMENT: 'test',
      SECURITY_RATE_LIMIT_MAX: '10000',
      AGENT_HOST: AGENT_URL,
      // The server prefers AGENT_ENDPOINT over AGENT_HOST (settings.ts:453),
      // and Playwright passes the parent env through, so an exported
      // AGENT_ENDPOINT would point the BFF at a different agent than the
      // specs probe.
      AGENT_ENDPOINT: AGENT_URL,
      COOKIE_SIGN: 'playwright-live-secret-32-chars-min-length',
    },
  },
});
