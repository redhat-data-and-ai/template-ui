import { once } from 'node:events';
import { test, expect, type Page } from '@playwright/test';
import { createLineageAgent } from '../helpers/lineage-agent.mjs';
import { HomePage } from '../page-objects/HomePage';

// Exercise the real Fastify SSE translator, HTTP proxy, Redux merge and replay.
// Only the upstream agent is replaced. No page.route() intercepts these requests.
const agent = createLineageAgent();
test.beforeAll(async () => {
  agent.listen(19999, '127.0.0.1');
  await once(agent, 'listening');
});
test.afterAll(async () => {
  agent.close();
  agent.closeAllConnections();
  await once(agent, 'close');
});

async function ask(page: Page, prompt: string) {
  const home = new HomePage(page);
  await home.goto();
  const stream = page.waitForResponse('**/api/proxy/agent/v1/stream');
  await home.submitPrompt(prompt);
  expect((await stream).headers()['content-type']).toContain('text/event-stream');
  await expect(page.getByText(/\(Synthetic data\)/)).toBeVisible();
  return page.getByTestId('lineage-viewer');
}

async function replay(page: Page) {
  const state = page.waitForResponse('**/api/proxy/agent/threads/*/state');
  await page.reload();
  expect((await state).ok()).toBe(true);
  await expect(page.getByText(/\(Synthetic data\)/)).toBeVisible();
}

function nextCall(page: Page) {
  return page.waitForRequest('**/api/proxy/agent/mcp/atlan/tools/call')
    .then(request => request.postDataJSON());
}

const downstreamReport = {
  name: 'traverse_lineage_tool', lineageScope: 'test-read-scope',
  arguments: { guids: ['b'], direction: 'DOWNSTREAM' },
};

test('direct lineage supports hover, keyboard inspection, zoom, fullscreen and replay', async ({ page }, info) => {
  const viewer = await ask(page, 'Show downstream lineage for Orders');
  await expect(viewer).toHaveCount(1);
  const graph = viewer.getByTestId('lineage-graph');
  await expect(graph.getByTestId('lineage-node')).toHaveCount(4);
  const root = graph.locator('[data-guid="a"]');
  await expect(graph.getByRole('group', { name: 'Orders', exact: true })).toHaveAttribute('aria-roledescription', 'node');
  await root.hover();
  await expect(graph.getByRole('tooltip')).toContainText('SALES.MARTS.Orders');
  await viewer.screenshot({ path: info.outputPath('lineage.png') });
  const inspect = root.getByRole('button', { name: 'Inspect Orders' });
  await inspect.focus();
  await expect(inspect).toHaveAccessibleDescription(/SALES\.MARTS\.Orders/);
  await page.keyboard.press('Escape');
  await expect(graph.getByRole('tooltip')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect(graph.getByRole('tooltip')).toContainText('SALES.MARTS.Orders');
  await graph.getByRole('button', { name: 'Transformation: Aggregate orders' }).focus();
  await expect(graph.getByRole('tooltip')).toContainText('Aggregate orders');
  await page.keyboard.press('Escape');
  await expect(graph.getByRole('tooltip')).toHaveCount(0);
  const width = async () => (await root.boundingBox())!.width;
  const inlineWidth = await width();
  await viewer.getByRole('button', { name: 'Expand viewer' }).click();
  await expect(viewer).toHaveRole('dialog');
  // Wait for the ResizeObserver and the fullscreen fit before measuring zoom.
  await expect.poll(width).toBeGreaterThan(inlineWidth);
  const initial = await width();
  await graph.getByRole('button', { name: 'Zoom in' }).click();
  await expect.poll(width).toBeGreaterThan(initial);
  await graph.getByRole('button', { name: 'Zoom out' }).click();
  await graph.getByRole('button', { name: 'Fit view' }).click();
  await expect.poll(width).toBeCloseTo(initial, 0);
  await page.keyboard.press('Escape');
  await expect(viewer).toHaveRole('region');
  await replay(page);
  await expect(viewer).toHaveCount(1);
  await expect(root).toContainText('Orders');
});

test('expansion, pagination and direction changes use the originating tool through the proxy', async ({ page }) => {
  const viewer = await ask(page, 'Show the dependencies of Orders');
  const call = nextCall(page);
  const list = page.waitForResponse('**/api/proxy/agent/mcp/atlan/tools/list');
  await viewer.getByRole('button', { name: 'Expand downstream from Report' }).click();
  expect((await list).ok()).toBe(true);
  expect(await call).toEqual(downstreamReport);
  await expect(viewer.locator('[data-guid="g"]')).toContainText('Executive overview');
  const nextPage = nextCall(page);
  await viewer.getByRole('button', { name: 'Load more downstream from Orders' }).click();
  expect((await nextPage).arguments).toEqual({ guids: ['a'], direction: 'DOWNSTREAM', offset: 3 });
  await expect(viewer.locator('[data-guid="e"]')).toContainText('Monthly forecast');
  await expect(viewer.getByTestId('lineage-node')).toHaveCount(7);
  const change = nextCall(page);
  await viewer.getByRole('button', { name: 'Upstream' }).click();
  expect((await change).arguments).toEqual({ guids: ['a'], direction: 'UPSTREAM' });
  await expect(viewer.locator('[data-guid="h"]')).toContainText('Order events');
  await expect(viewer.locator('[data-guid="g"]')).toHaveCount(0);
  await viewer.getByRole('button', { name: 'Downstream' }).click();
  await expect(viewer.locator('[data-guid="g"]')).toBeVisible();
});

test('a delegated result keeps its own expansion scope and survives replay', async ({ page }) => {
  const viewer = await ask(page, 'Show delegated lineage');
  await expect(viewer).toHaveCount(1);
  await replay(page);
  const call = nextCall(page);
  await viewer.getByRole('button', { name: 'Expand downstream from Report' }).click();
  expect(await call).toEqual(downstreamReport);
  await expect(viewer.locator('[data-guid="g"]')).toBeVisible();
});

test('a read-only graph fits a narrow chat and offers inspection without new requests', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const viewer = await ask(page, 'Show readonly lineage');
  await page.getByRole('button', { name: 'Toggle sidebar' }).click();
  await expect(page.getByRole('navigation', { name: 'Sidebar navigation' })).not.toBeInViewport();
  await expect(viewer.getByTestId('lineage-node')).toHaveCount(4);
  await expect(viewer.getByRole('button', { name: 'Upstream' })).toBeDisabled();
  await expect(viewer.getByRole('button', { name: /downstream from/i })).toHaveCount(0);
  await viewer.scrollIntoViewIfNeeded();
  await viewer.screenshot({ path: info.outputPath('lineage-mobile.png') });
  await expect(viewer.getByRole('button', { name: 'Fit view' })).toBeInViewport({ ratio: 0.99 });
  await viewer.getByRole('button', { name: 'Expand viewer' }).click();
  await expect(viewer).toHaveRole('dialog');
  await expect(viewer.locator('[data-guid="b"]')).toBeInViewport({ ratio: 0.99 });
  await viewer.getByRole('button', { name: 'Exit fullscreen' }).click();
  await expect(viewer).toHaveRole('region');
});

test('multiple results stay independent and repeated SSE frames do not duplicate viewers', async ({ page }) => {
  const viewers = await ask(page, 'Show multiple lineage results');
  await expect(viewers).toHaveCount(2);
  await viewers.first().getByRole('button', { name: 'Expand downstream from Report' }).click();
  await expect(viewers.first().locator('[data-guid="g"]')).toBeVisible();
  await expect(viewers.last().locator('[data-guid="g"]')).toHaveCount(0);
  await expect(viewers.last().locator('[data-guid="h"]')).toBeVisible();
  await replay(page);
  await expect(viewers).toHaveCount(2);
  await expect(viewers.first().locator('[data-guid="b"]')).toBeVisible();
  await expect(viewers.last().locator('[data-guid="h"]')).toBeVisible();
});

test('the sandboxed MCP App receives structured data, requests fullscreen and calls the tool', async ({ page }) => {
  const read = page.waitForResponse('**/api/proxy/agent/mcp/atlan/resources/read');
  const viewer = await ask(page, 'Show a lineage widget');
  expect((await read).request().postDataJSON()).toEqual({ uri: 'ui://atlan/lineage.html' });
  const host = viewer.getByTestId('mcp-app-host');
  const proxy = host.locator('iframe');
  await expect(proxy).toHaveAttribute('src', /^http:\/\/127\.0\.0\.1:18081\/sandbox_proxy\.html/);
  const inner = proxy.contentFrame().locator('iframe');
  await expect(inner).toHaveAttribute('sandbox', /allow-scripts/);
  const widget = inner.contentFrame();
  await expect(widget.getByText('Report', { exact: true })).toBeVisible();
  await expect(viewer.getByTestId('lineage-graph')).toHaveCount(0);
  const call = nextCall(page);
  await widget.getByRole('button', { name: 'Trace sources' }).click();
  expect(await call).toEqual({
    ...downstreamReport, arguments: { guids: ['a'], direction: 'UPSTREAM' },
  });
  await expect(widget.getByText('Order events')).toBeVisible();
  await widget.getByRole('button', { name: 'View fullscreen' }).click();
  await expect(widget.locator('output')).toHaveText('fullscreen');
  await expect(viewer).toHaveRole('dialog');
  await viewer.getByRole('button', { name: 'Exit fullscreen' }).click();
  await expect(widget.getByText('Order events')).toBeVisible();
  await expect(widget.locator('body')).not.toHaveAttribute('data-scope-leaked', 'true');
});

test('an invalid widget MIME type falls back to the catalog entity map', async ({ page }) => {
  const read = page.waitForResponse('**/api/proxy/agent/mcp/atlan/resources/read');
  const viewer = await ask(page, 'Show the fallback graph');
  expect((await read).request().postDataJSON()).toEqual({ uri: 'ui://atlan/invalid.html' });
  await expect(viewer.getByTestId('lineage-graph')).toBeVisible();
  await expect(viewer.locator('iframe')).toHaveCount(0);
  await expect(viewer.locator('[data-guid="a"]')).toContainText('Orders');
  await viewer.getByRole('button', { name: 'Transformation: Aggregate orders' }).focus();
  await expect(viewer.getByRole('tooltip')).toContainText('Aggregate orders');
  const next = nextCall(page);
  await viewer.getByRole('button', { name: 'Load more downstream from Orders' }).click();
  expect((await next).arguments.offset).toBe(3);
  await expect(viewer.locator('[data-guid="e"]')).toContainText('Monthly forecast');
});

test('denied expansion leaves the current graph usable', async ({ page }) => {
  const viewer = await ask(page, 'Show lineage');
  await viewer.getByRole('button', { name: 'Expand downstream from Daily orders' }).click();
  await expect(viewer.getByRole('alert')).toBeVisible();
  await expect(viewer.getByTestId('lineage-node')).toHaveCount(4);
  await viewer.getByRole('button', { name: 'Expand downstream from Report' }).click();
  await expect(viewer.locator('[data-guid="g"]')).toBeVisible();
  await expect(viewer.getByRole('alert')).toHaveCount(0);
});

for (const scenario of ['sibling', 'denied', 'malformed']) {
  test(`${scenario} results leave the text reply intact without rendering lineage`, async ({ page }) => {
    const viewer = await ask(page, scenario);
    await expect(viewer).toHaveCount(0);
    await replay(page);
    await expect(viewer).toHaveCount(0);
  });
}
