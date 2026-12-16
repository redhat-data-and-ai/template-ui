import { test, expect } from '@playwright/test';
import { HomePage } from '../page-objects/HomePage';
import { ChatPage } from '../page-objects/ChatPage';
import { mountConfig } from '../helpers/config-mount';
import { mockAgentStream } from '../helpers/sse-mock';

const MOCK_RESPONSE = 'Hello from the test agent!';

test.describe('Chat flow smoke test', () => {
  test.beforeEach(async ({ page }) => {
    await mountConfig(page, { title: 'Test Agent' });
    await mockAgentStream(page, MOCK_RESPONSE);
  });

  test('home page loads with textarea and submit button', async ({ page }) => {
    const home = new HomePage(page);
    await home.goto();

    await expect(page.locator('textarea')).toBeVisible();
    await expect(page.locator('button[type="submit"]')).toBeVisible();
  });

  test('submitting a prompt navigates to the chat route', async ({ page }) => {
    const home = new HomePage(page);
    const chat = new ChatPage(page);

    await home.goto();
    await home.submitPrompt('What can you do?');

    await chat.expectChatRoute();
  });

  test('home and chat composers grow, scroll, and shrink', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 520 });
    const home = new HomePage(page);
    const chat = new ChatPage(page);
    const composer = page.locator('textarea');
    const send = page.getByRole('button', { name: 'Send message' });

    await home.goto();
    for (const view of ['home', 'chat']) {
      await expect(composer).toBeEnabled();
      const initialHeight = await composer.evaluate((el) => el.clientHeight);

      await composer.fill('First line');
      await composer.press('Shift+Enter');
      await composer.press('Shift+Enter');
      expect(await composer.evaluate((el) => el.clientHeight)).toBeGreaterThan(initialHeight);

      await composer.fill('A long prompt\n'.repeat(50));
      const cappedHeight = await composer.evaluate((el) => el.clientHeight);
      await composer.fill('A longer prompt\n'.repeat(100));
      expect(await composer.evaluate((el) => el.clientHeight)).toBe(cappedHeight);
      expect(await composer.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
        return el.scrollTop;
      })).toBeGreaterThan(0);
      await expect(send).toBeInViewport();

      await composer.clear();
      expect(await composer.evaluate((el) => el.clientHeight)).toBe(initialHeight);

      if (view === 'home') {
        await home.submitPrompt('What can you do?');
        await chat.expectChatRoute();
        await expect(page.getByRole('textbox', { name: 'Type a message' })).toBeVisible();
        await chat.waitForAIResponse();
      }
    }

    await composer.fill('Follow-up\n'.repeat(20));
    await composer.press('Enter');
    await expect(composer).toHaveValue('');
  });

  test('chat page shows AI response after streaming completes', async ({ page }) => {
    const home = new HomePage(page);
    const chat = new ChatPage(page);

    await home.goto();
    await home.submitPrompt('Tell me something interesting.');

    await chat.expectChatRoute();
    await chat.waitForAIResponse();

    const bodyText = await chat.getBodyText();
    expect(bodyText).toContain(MOCK_RESPONSE);
  });
});
