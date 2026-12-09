import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { createTestStore } from './test-utils/createTestStore';
import { setTheme } from './redux/slices/userSettings';
import type { BrandingConfig, FeaturesConfig } from './services/config.service';
import App from './App';

vi.mock('./services/config.service', () => ({
  fetchBranding: vi.fn(),
  fetchFeatures: vi.fn(),
}));

vi.mock('./lib/role-utils', () => ({
  isPrivilegedUser: vi.fn(() => false),
}));

const pageFlags = vi.hoisted(() => ({ homeThrows: false }));

vi.mock('./components/AnnouncementBanner', () => ({
  AnnouncementBanner: () => <div data-testid="announcement" />,
}));
vi.mock('./components/ToastNotifications', () => ({
  ToastNotifications: () => <div data-testid="toasts" />,
}));
vi.mock('./components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <div data-testid="layout">{children}</div>,
}));
vi.mock('./pages/HomePage', () => ({
  HomePage: () => {
    if (pageFlags.homeThrows) throw new Error('home exploded');
    return <div>Home page</div>;
  },
}));
vi.mock('./pages/ChatPage', async () => {
  const { useParams } = await import('react-router-dom');
  return {
    ChatRoutePage: () => <div>Chat page {useParams().threadId}</div>,
  };
});
vi.mock('./pages/ConsentPage', () => ({ ConsentPage: () => <div>Consent page</div> }));
vi.mock('./pages/SettingsPage', () => ({ SettingsPage: () => <div>Settings page</div> }));
vi.mock('./pages/ProjectChatPage', async () => {
  const { useParams } = await import('react-router-dom');
  return {
    ProjectChatPage: () => <div>Project page {useParams().projectId}</div>,
  };
});
vi.mock('./pages/EvalDatasetPage', () => ({ EvalDatasetPage: () => <div>Eval dataset page</div> }));

import { fetchBranding, fetchFeatures } from './services/config.service';
import { isPrivilegedUser } from './lib/role-utils';

const branding: BrandingConfig = {
  logo_url: '/logo.png',
  title: 'My Agent',
  version: '1.0',
  colors: {
    light: { primary: '#111111', accent: '#222222', background: '#ffffff', foreground: '#000000' },
    dark: { primary: '#aaaaaa', accent: '#bbbbbb', background: '#000000', foreground: '#ffffff' },
  },
};

const features: FeaturesConfig = {
  debug_mode_default: true,
  auth_enabled: true,
  memory_enabled: false,
};

type Store = ReturnType<typeof createTestStore>;

function renderApp(path = '/', store: Store = createTestStore()) {
  render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

const originalAppData = window.APP_DATA;
const rootStyle = document.documentElement.style;

describe('App', () => {
  let favicon: HTMLLinkElement;

  beforeEach(() => {
    vi.mocked(fetchBranding).mockResolvedValue(branding);
    vi.mocked(fetchFeatures).mockResolvedValue(features);
    vi.mocked(isPrivilegedUser).mockReturnValue(false);
    pageFlags.homeThrows = false;
    window.APP_DATA = { ...originalAppData };
    favicon = document.createElement('link');
    favicon.rel = 'icon';
    favicon.href = 'http://localhost/old.ico';
    document.head.appendChild(favicon);
    document.title = 'initial';
    for (const p of ['--primary', '--accent', '--background', '--foreground']) rootStyle.removeProperty(p);
  });

  afterEach(() => {
    window.APP_DATA = originalAppData;
    favicon.remove();
    vi.restoreAllMocks();
  });

  it('shows the loading state, then redirects / to the chat home page', async () => {
    renderApp('/');
    expect(screen.getByRole('status', { name: 'Loading application' })).toHaveTextContent(
      'Loading configuration...',
    );
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(screen.getByTestId('layout')).toBeInTheDocument();
    expect(screen.getByTestId('announcement')).toBeInTheDocument();
    expect(screen.getByTestId('toasts')).toBeInTheDocument();
  });

  it('applies dark branding colours, title and favicon (falling back to logo_url)', async () => {
    const store = renderApp('/chat');
    await screen.findByText('Home page');
    expect(store.getState().userSettings.theme).toBe('dark');
    await waitFor(() => expect(rootStyle.getPropertyValue('--primary')).toBe('#aaaaaa'));
    expect(rootStyle.getPropertyValue('--accent')).toBe('#bbbbbb');
    expect(rootStyle.getPropertyValue('--background')).toBe('#000000');
    expect(rootStyle.getPropertyValue('--foreground')).toBe('#ffffff');
    expect(document.title).toBe('My Agent');
    expect(favicon.getAttribute('href')).toBe('/logo.png');
  });

  it('applies light colours and prefers favicon_url', async () => {
    vi.mocked(fetchBranding).mockResolvedValue({ ...branding, favicon_url: '/fav.ico' });
    const store = createTestStore();
    store.dispatch(setTheme('light'));
    renderApp('/chat', store);
    await screen.findByText('Home page');
    await waitFor(() => expect(rootStyle.getPropertyValue('--primary')).toBe('#111111'));
    expect(favicon.getAttribute('href')).toBe('/fav.ico');
  });

  it('skips title and favicon updates when not provided', async () => {
    vi.mocked(fetchBranding).mockResolvedValue({ ...branding, title: '', logo_url: '' });
    renderApp('/chat');
    await screen.findByText('Home page');
    await waitFor(() => expect(rootStyle.getPropertyValue('--primary')).toBe('#aaaaaa'));
    expect(document.title).toBe('initial');
    expect(favicon.getAttribute('href')).toBe('http://localhost/old.ico');
  });

  it('tolerates a missing <link rel="icon"> element', async () => {
    favicon.remove();
    vi.mocked(fetchBranding).mockResolvedValue({ ...branding, favicon_url: '/x.ico' });
    renderApp('/chat');
    await screen.findByText('Home page');
    await waitFor(() => expect(document.title).toBe('My Agent'));
    expect(document.querySelector("link[rel='icon']")).toBeNull();
  });

  it('does nothing to the DOM when branding has no colours for the theme', async () => {
    vi.mocked(fetchBranding).mockResolvedValue({ ...branding, colors: undefined } as unknown as BrandingConfig);
    renderApp('/chat');
    await screen.findByText('Home page');
    expect(rootStyle.getPropertyValue('--primary')).toBe('');
    expect(document.title).toBe('initial');
  });

  it('seeds branding and features from server-injected APP_DATA', async () => {
    let resolveBranding!: (b: BrandingConfig) => void;
    vi.mocked(fetchBranding).mockReturnValue(new Promise((r) => { resolveBranding = r; }));
    window.APP_DATA = {
      ...originalAppData,
      branding: { ...branding, title: 'Server Title' },
      features: { ...features, debug_mode_default: false },
    };
    const store = renderApp('/chat');
    // branding already present, so no loading screen while config loads
    expect(screen.queryByText('Loading configuration...')).not.toBeInTheDocument();
    expect(screen.getByText('Home page')).toBeInTheDocument();
    expect(store.getState().config.features?.debug_mode_default).toBe(false);
    expect(store.getState().userSettings.debugMode).toBe(false);
    await waitFor(() => expect(document.title).toBe('Server Title'));

    resolveBranding(branding);
    await waitFor(() => expect(store.getState().config.loading).toBe(false));
    // fetched features override the default
    expect(store.getState().userSettings.debugMode).toBe(true);
    await waitFor(() => expect(document.title).toBe('My Agent'));
  });

  it('does not apply config defaults when fetched config has no features', async () => {
    vi.mocked(fetchFeatures).mockResolvedValue(null as unknown as FeaturesConfig);
    const store = renderApp('/chat');
    await screen.findByText('Home page');
    await waitFor(() => expect(store.getState().config.loading).toBe(false));
    expect(store.getState().userSettings.debugMode).toBe(false);
  });

  it('renders with defaults and warns when config loading fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(fetchBranding).mockRejectedValue(new Error('config down'));
    const store = renderApp('/chat');
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(store.getState().config.error).toBe('config down');
    expect(store.getState().userSettings.debugMode).toBe(false);
    expect(warn).toHaveBeenCalledWith('Config load failed, using defaults:', 'config down');
  });

  it.each([
    ['/consent', 'Consent page'],
    ['/chat/t-123', 'Chat page t-123'],
    ['/project/p-9', 'Project page p-9'],
    ['/settings', 'Settings page'],
  ])('routes %s', async (path, text) => {
    renderApp(path);
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('renders the consent page outside the app layout', async () => {
    renderApp('/consent');
    await screen.findByText('Consent page');
    expect(screen.queryByTestId('layout')).not.toBeInTheDocument();
  });

  it('shows the eval dataset page only to privileged users', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    renderApp('/eval/dataset');
    expect(await screen.findByText('Eval dataset page')).toBeInTheDocument();
  });

  it('redirects non-privileged users away from the eval dataset page', async () => {
    renderApp('/eval/dataset');
    expect(await screen.findByText('Home page')).toBeInTheDocument();
    expect(screen.queryByText('Eval dataset page')).not.toBeInTheDocument();
  });

  it('logs top-level render errors through the error boundary', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    pageFlags.homeThrows = true;
    renderApp('/chat');
    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        'Top-level application error:',
        expect.objectContaining({ message: 'home exploded' }),
        expect.anything(),
      ),
    );
    expect(screen.queryByText('Home page')).not.toBeInTheDocument();
  });
});
