import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DisclaimerText } from './DisclaimerText';

function renderText(text: string) {
  render(<DisclaimerText text={text} testId="notice" />);
  return screen.getByTestId('notice');
}

describe('DisclaimerText', () => {
  afterEach(cleanup);

  it('renders "- " lines as a bulleted list', () => {
    const notice = renderText('- First point.\n- Second point.\n- Third point.');

    const items = within(notice).getAllByRole('listitem');
    expect(items.map(item => item.textContent)).toEqual(['First point.', 'Second point.', 'Third point.']);
  });

  it('keeps line breaks inside a paragraph', () => {
    const notice = renderText('Line one.\nLine two.');

    expect(notice.querySelector('p')?.textContent).toBe('Line one.\nLine two.');
    expect(notice.querySelector('p')).toHaveClass('whitespace-pre-line');
  });

  it('renders markdown links and bare URLs as links that open in a new tab', () => {
    const notice = renderText('Request one from [the hub](https://hub.example.com/item?id=1&x=2).\nOr see https://docs.example.com/sa');

    const hub = within(notice).getByRole('link', { name: 'the hub' });
    expect(hub).toHaveAttribute('href', 'https://hub.example.com/item?id=1&x=2');
    expect(hub).toHaveAttribute('target', '_blank');
    expect(hub).toHaveAttribute('rel', 'noopener noreferrer');
    expect(within(notice).getByRole('link', { name: 'https://docs.example.com/sa' })).toHaveAttribute('href', 'https://docs.example.com/sa');
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,hi',
    '/relative/path',
    'mailto:someone@example.com',
    '//a.example/protocol-relative',
  ])('does not make a link for a non-http(s) URL (%s)', (url) => {
    const notice = renderText(`[click](${url})`);

    expect(within(notice).queryByRole('link')).toBeNull();
    expect(notice).toHaveTextContent('click');
  });

  it('does not render raw HTML, images, or headings', () => {
    const notice = renderText('# Title\n\n<b>bold</b><script>alert(1)</script><img src=x onerror=alert(1)>\n\n![pic](https://example.com/a.png)');

    expect(notice.querySelector('b, script, img, h1')).toBeNull();
    expect(notice).toHaveTextContent('Title');
    // Tags are dropped; any text between them stays as inert text.
    expect(notice.innerHTML).not.toMatch(/<(script|img|b)\b|onerror/i);
  });
});
