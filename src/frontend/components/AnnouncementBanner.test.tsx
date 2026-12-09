import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AnnouncementBanner } from './AnnouncementBanner';

function mockFetchJson(body: unknown, ok = true) {
  return vi.fn().mockResolvedValue({ ok, json: () => Promise.resolve(body) } as Response);
}

function dismissedKeys() {
  const keys: string[] = [];
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    if (k?.startsWith('announcement_dismissed_')) keys.push(k);
  }
  return keys;
}

describe('AnnouncementBanner', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fetches the announcement and renders it with the given variant', async () => {
    const fetchMock = mockFetchJson({ enabled: true, message: 'Maintenance tonight', type: 'warning' });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<AnnouncementBanner />);
    expect(await screen.findByText('Maintenance tonight')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/api/announcement');
    expect(container.querySelector('.pf-m-warning')).not.toBeNull();
  });

  it.each(['danger', 'success', 'info'])('supports the %s variant', async (type) => {
    vi.stubGlobal('fetch', mockFetchJson({ enabled: true, message: `msg ${type}`, type }));
    const { container } = render(<AnnouncementBanner />);
    expect(await screen.findByText(`msg ${type}`)).toBeInTheDocument();
    if (type !== 'info') expect(container.querySelector(`.pf-m-${type}`)).not.toBeNull();
  });

  it('falls back to info for unknown or missing type', async () => {
    vi.stubGlobal('fetch', mockFetchJson({ enabled: true, message: 'Hello', type: 'bogus' }));
    const { container } = render(<AnnouncementBanner />);
    expect(await screen.findByText('Hello')).toBeInTheDocument();
    expect(container.querySelector('.pf-m-info')).not.toBeNull();
  });

  it('renders nothing when disabled, without message, or response not ok', async () => {
    for (const [body, ok] of [
      [{ enabled: false, message: 'x' }, true],
      [{ enabled: true }, true],
      [{ enabled: true, message: 'x' }, false],
    ] as const) {
      const fetchMock = mockFetchJson(body, ok);
      vi.stubGlobal('fetch', fetchMock);
      const { container, unmount } = render(<AnnouncementBanner />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      await act(async () => {});
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it('ignores fetch errors', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<AnnouncementBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(container).toBeEmptyDOMElement();
  });

  it('dismisses on close and remembers it in sessionStorage', async () => {
    const user = userEvent.setup();
    // include an astral-plane character to exercise surrogate-pair hashing
    const message = 'Party time \u{1F389}';
    vi.stubGlobal('fetch', mockFetchJson({ enabled: true, message }));
    const { container, unmount } = render(<AnnouncementBanner />);
    expect(await screen.findByText(message)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /close/i }));
    expect(container).toBeEmptyDOMElement();
    const keys = dismissedKeys();
    expect(keys).toHaveLength(1);
    expect(sessionStorage.getItem(keys[0])).toBe('1');
    unmount();

    // re-mount: previously dismissed message stays hidden
    const fetchMock = mockFetchJson({ enabled: true, message });
    vi.stubGlobal('fetch', fetchMock);
    const second = render(<AnnouncementBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await act(async () => {});
    expect(second.container).toBeEmptyDOMElement();
  });

  it('still dismisses when sessionStorage.setItem throws', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', mockFetchJson({ enabled: true, message: 'Full storage' }));
    vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceeded');
    });
    const { container } = render(<AnnouncementBanner />);
    await screen.findByText('Full storage');
    await user.click(screen.getByRole('button', { name: /close/i }));
    expect(container).toBeEmptyDOMElement();
  });

  it('does not update state after unmount', async () => {
    let resolveFetch!: (v: Response) => void;
    let resolveJson!: (v: unknown) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { resolveFetch = r; })));
    const first = render(<AnnouncementBanner />);
    first.unmount();
    await act(async () => {
      resolveFetch({ ok: true, json: () => Promise.resolve({ enabled: true, message: 'late' }) } as Response);
    });
    expect(screen.queryByText('late')).not.toBeInTheDocument();

    // unmount between fetch resolving and json resolving
    const jsonPromise = new Promise((r) => { resolveJson = r; });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => jsonPromise } as Response));
    const second = render(<AnnouncementBanner />);
    await act(async () => {});
    second.unmount();
    await act(async () => {
      resolveJson({ enabled: true, message: 'later' });
    });
    expect(screen.queryByText('later')).not.toBeInTheDocument();
  });
});
