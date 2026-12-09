import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { render, screen } from '@testing-library/react';
import { createTestStore } from './test-utils/createTestStore';
import App from './App';

const features = vi.hoisted(() => ({
  debug_mode_default: false,
  auth_enabled: true,
  memory_enabled: true,
  temporal_support_enabled: true,
}));

vi.mock('./services/config.service', () => ({
  fetchBranding: vi.fn(async () => ({ title: 'Test Agent' })),
  fetchFeatures: vi.fn(async () => ({ ...features })),
}));

vi.mock('./components/layout/AppLayout', () => ({
  AppLayout: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('./components/AnnouncementBanner', () => ({ AnnouncementBanner: () => null }));
vi.mock('./components/ToastNotifications', () => ({ ToastNotifications: () => null }));
vi.mock('./pages/HomePage', () => ({ HomePage: () => <div>home-page</div> }));
vi.mock('./pages/ChatPage', () => ({ ChatRoutePage: () => <div>chat-page</div> }));
vi.mock('./pages/ConsentPage', () => ({ ConsentPage: () => <div>consent-page</div> }));
vi.mock('./pages/SettingsPage', () => ({ SettingsPage: () => <div>settings-page</div> }));
vi.mock('./pages/WorkflowsPage', () => ({ WorkflowsPage: () => <div>workflows-page</div> }));
vi.mock('./pages/ServiceAccountsPage', () => ({
  ServiceAccountsPage: () => <div>service-accounts-page</div>,
}));
vi.mock('./pages/ProjectChatPage', () => ({ ProjectChatPage: () => <div>project-page</div> }));
vi.mock('./pages/EvalDatasetPage', () => ({ EvalDatasetPage: () => <div>eval-page</div> }));

type AppDataWindow = Window & { APP_DATA?: Record<string, unknown> };

function renderAt(path: string) {
  return render(
    <Provider store={createTestStore()}>
      <MemoryRouter initialEntries={[path]}>
        <App />
      </MemoryRouter>
    </Provider>,
  );
}

describe('App — workflow routes', () => {
  const appWindow = window as AppDataWindow;
  const originalAppData = appWindow.APP_DATA;

  function setUserRole(role: string) {
    appWindow.APP_DATA = { ...originalAppData, userRole: role };
  }

  beforeEach(() => {
    features.temporal_support_enabled = true;
  });

  afterEach(() => {
    appWindow.APP_DATA = originalAppData;
  });

  it.each([
    ['/workflows', 'workflows-page'],
    ['/service-accounts', 'service-accounts-page'],
  ])('renders %s for privileged users when workflows are enabled', async (path, page) => {
    setUserRole('admins');
    renderAt(path);

    expect(await screen.findByText(page)).toBeInTheDocument();
  });

  it.each(['/workflows', '/service-accounts'])(
    'redirects non-privileged users away from %s',
    async (path) => {
      setUserRole('viewers');
      renderAt(path);

      expect(await screen.findByText('home-page')).toBeInTheDocument();
      expect(screen.queryByText(/workflows-page|service-accounts-page/)).not.toBeInTheDocument();
    },
  );

  it.each(['/workflows', '/service-accounts'])(
    'redirects privileged users away from %s when workflows are disabled',
    async (path) => {
      features.temporal_support_enabled = false;
      setUserRole('admins');
      renderAt(path);

      expect(await screen.findByText('home-page')).toBeInTheDocument();
      expect(screen.queryByText(/workflows-page|service-accounts-page/)).not.toBeInTheDocument();
    },
  );
});
