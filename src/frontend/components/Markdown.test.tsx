import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { Markdown } from './Markdown';

describe('Markdown sanitisation', () => {
  it.each([true, false])('does not render javascript: links (styled=%s)', (styled) => {
    const { container } = render(<Markdown styled={styled}>{'[x](javascript:alert(1))'}</Markdown>);
    const href = container.querySelector('a')?.getAttribute('href') ?? '';
    expect(href.toLowerCase()).not.toContain('javascript:');
  });

  it('does not render raw HTML or scripts', () => {
    const { container } = render(
      <Markdown styled>{'<script>alert(1)</script><img src=x onerror=alert(1)><b onclick="x()">bold</b>'}</Markdown>,
    );
    expect(container.querySelector('script')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.innerHTML).not.toContain('onerror');
    expect(container.innerHTML).not.toContain('onclick');
  });

  it('drops markdown images', () => {
    const { container } = render(<Markdown styled>{'![alt](https://example.com/a.png)'}</Markdown>);
    expect(container.querySelector('img')).toBeNull();
  });

  it('opens styled links in a new tab with noopener noreferrer', () => {
    const { container } = render(<Markdown styled>{'[ok](https://example.com)'}</Markdown>);
    const a = container.querySelector('a');
    expect(a?.getAttribute('target')).toBe('_blank');
    expect(a?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('renders GFM tables', () => {
    const { container } = render(<Markdown>{'| a | b |\n|---|---|\n| 1 | 2 |'}</Markdown>);
    expect(container.querySelector('table')).not.toBeNull();
  });
});
