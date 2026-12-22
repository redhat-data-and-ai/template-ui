import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: process.env.CI ? 60_000 : 30_000,
  expect: { timeout: process.env.CI ? 15_000 : 10_000 },
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: 'http://localhost:18080',
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: [{
    command: 'node dist/server/sandbox.js',
    url: 'http://127.0.0.1:18081/sandbox_proxy.js',
    reuseExistingServer: !process.env.CI,
    env: { MCP_APPS_HOST_ORIGIN: 'http://localhost:18080' },
  }, {
    // Bypasses --env-file=.env (not needed in CI) by invoking the compiled server directly.
    command: 'node dist/server/index.js',
    url: 'http://localhost:18080',
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      PORT: '18080',
      UI_BIND_HOST: '127.0.0.1',
      MCP_APPS_SANDBOX_ORIGIN: 'http://127.0.0.1:18081',
      AUTH_ENABLED: 'false',
      ENVIRONMENT: 'test',
      SECURITY_RATE_LIMIT_MAX: '10000',
      AGENT_HOST: 'http://127.0.0.1:19999',
      COOKIE_SIGN: 'playwright-test-secret-32-chars-min-length',
    },
  }],
});
