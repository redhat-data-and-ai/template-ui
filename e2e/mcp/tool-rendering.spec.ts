import { test, expect } from '@playwright/test';
import { mountConfig } from '../helpers/config-mount';
import { ChatPage } from '../page-objects/ChatPage';
import { HomePage } from '../page-objects/HomePage';
import { mockAgentHealthy, mockThreadState, tokenChunk } from '../helpers/sse-mock';
import type { Page } from '@playwright/test';

/**
 * Consumer-contract tests for the MCP tool activity panel (RHITAIF-1478).
 *
 * **These are NOT end-to-end coverage of TC-INT-02, and the ticket should not
 * be scored as if they were.** They stub `mcp_status` SSE frames in the
 * browser and assert the UI renders them. Nothing in template-agent emits
 * that event: a repo-wide search finds only the REST route
 * `GET /mcp/{name}/status` (`mcp_routes.py:140`), and there is no
 * `get_stream_writer` or custom event dispatch anywhere under `deep_agent/`.
 * The only MCP event the agent actually streams is `mcp_auth_required`.
 *
 * So what these tests genuinely guard is the browser chain
 * SSEProcessor -> StreamingManager -> McpStatusPanel, which is real code that
 * really would break without them. What they cannot guard is the producer,
 * because there is no producer, and the BFF relay at
 * `proxy.router.ts:621-631`, because the stub intercepts before it.
 *
 * Keeping them is deliberate. Deleting them would lose working regression
 * cover for the consumer; relabelling them stops the ticket claiming
 * integration coverage it does not have.
 *
 * Two surfaces, both fed by the SSE stream:
 *
 *   `mcp_status` events  → the MCP tool activity panel (`McpStatusPanel`),
 *                          which colours each tool by status: green for
 *                          success/completed/ok, red for error/failed, blue
 *                          for calling/pending/running.
 *   `token` events       → the assistant message body.
 *
 * The panel is the live, per-run view of MCP state and is a different surface
 * from the settings page covered in `auth-states.spec.ts`.
 */

/** Stream `mcp_status` events followed by assistant text, then DONE. */
async function mockMcpStatusStream(
  page: Page,
  events: ReadonlyArray<{ tool: string; status: string }>,
  responseText = 'Done.',
): Promise<void> {
  await page.route('**/api/proxy/agent/v1/stream', (route) => {
    const lines = events
      .map((e) => `data: ${JSON.stringify({ type: 'mcp_status', ...e })}\n\n`)
      .join('');
    return route.fulfill({
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
      body: lines + tokenChunk(responseText, 0) + 'data: [DONE]\n\n',
    });
  });
}

test.describe('MCP tool activity panel (consumer contract, no live producer)', () => {
  test.beforeEach(async ({ page }) => {
    await mountConfig(page, { title: 'MCP Rendering' });
    await mockAgentHealthy(page);
    await mockThreadState(page);
  });

  test('renders the MCP tool activity panel when status events arrive', async ({ page }) => {
    await mockMcpStatusStream(page, [{ tool: 'calculate_bmi', status: 'calling' }]);

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('use the bmi tool');
    await chat.expectChatRoute();

    await expect(page.getByRole('region', { name: 'MCP tool status' })).toBeVisible();
    await expect(page.getByText('calculate_bmi')).toBeVisible();
  });

  test('renders one entry per tool call', async ({ page }) => {
    await mockMcpStatusStream(page, [
      { tool: 'first_tool', status: 'calling' },
      { tool: 'second_tool', status: 'calling' },
      { tool: 'third_tool', status: 'success' },
    ]);

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('use three tools');
    await chat.expectChatRoute();

    const panel = page.getByRole('region', { name: 'MCP tool status' });
    const items = panel.locator('li');
    await expect(items).toHaveCount(3);
    await expect(items.nth(0)).toContainText('first_tool');
    await expect(items.nth(1)).toContainText('second_tool');
    await expect(items.nth(2)).toContainText('third_tool');
  });

  test('a failed tool call is visually distinct from a successful one', async ({ page }) => {
    await mockMcpStatusStream(page, [
      { tool: 'good_tool', status: 'success' },
      { tool: 'bad_tool', status: 'error' },
    ]);

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('run both');
    await chat.expectChatRoute();

    const panel = page.getByRole('region', { name: 'MCP tool status' });
    await expect(panel.getByText('good_tool')).toBeVisible();
    await expect(panel.getByText('bad_tool')).toBeVisible();

    // Green for success, red for error (labelColorForStatus in
    // McpStatusPanel.tsx). Scoped to each row on purpose: panel-wide counts
    // stay 1 and 1 even if the mapping is reversed, so they would not catch
    // a failed call being painted as a successful one.
    const row = (tool: string) => panel.locator('li').filter({ hasText: tool });
    await expect(row('good_tool').locator('.pf-m-green')).toHaveCount(1);
    await expect(row('bad_tool').locator('.pf-m-red')).toHaveCount(1);
  });

  test('an in-progress tool call is marked as in progress, not as success', async ({ page }) => {
    await mockMcpStatusStream(page, [{ tool: 'slow_tool', status: 'running' }]);

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('start the slow tool');
    await chat.expectChatRoute();

    const panel = page.getByRole('region', { name: 'MCP tool status' });
    await expect(panel.locator('li').filter({ hasText: 'slow_tool' })).toContainText('running');
    await expect(panel.locator('.pf-m-blue')).toHaveCount(1);
    await expect(panel.locator('.pf-m-green')).toHaveCount(0);
  });

  test('an unknown status does not break the panel', async ({ page }) => {
    await mockMcpStatusStream(page, [{ tool: 'odd_tool', status: 'something-unexpected' }]);

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('go');
    await chat.expectChatRoute();

    await expect(page.getByRole('region', { name: 'MCP tool status' })).toBeVisible();
    await expect(page.getByText('odd_tool')).toBeVisible();
  });

  test('a tool name with special characters renders without mangling', async ({ page }) => {
    // Prefixed names like `template__calculate_bmi` are normal once
    // `tool_prefix` is set in mcp.json.
    await mockMcpStatusStream(page, [
      { tool: 'template__calculate_bmi', status: 'success' },
    ]);

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('go');
    await chat.expectChatRoute();

    await expect(page.getByText('template__calculate_bmi')).toBeVisible();
  });

  test('the panel is absent when no MCP tools were used', async ({ page }) => {
    await mockMcpStatusStream(page, [], 'No tools needed.');

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('just chat');
    await chat.expectChatRoute();
    await chat.waitForAIResponse();

    await expect(page.getByRole('region', { name: 'MCP tool status' })).toHaveCount(0);
  });

  test('the assistant response still renders alongside tool activity', async ({ page }) => {
    await mockMcpStatusStream(
      page,
      [{ tool: 'calculate_bmi', status: 'success' }],
      'Your BMI is 24.7, which is Normal.',
    );

    const home = new HomePage(page);
    const chat = new ChatPage(page);
    await home.goto();
    await home.submitPrompt('what is my bmi');
    await chat.expectChatRoute();
    await chat.waitForAIResponse();

    expect(await chat.getBodyText()).toContain('Your BMI is 24.7');
  });
});
