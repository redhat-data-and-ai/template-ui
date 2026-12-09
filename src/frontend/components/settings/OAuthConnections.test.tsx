import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, waitFor, fireEvent, render, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { configureStore } from '@reduxjs/toolkit';
import { renderWithProviders } from '../../test-utils/render';
import { OAuthConnections } from './OAuthConnections';
import type { McpOAuthConnection } from '../../services/mcp-oauth-api';
import chatsReducer from '../../redux/slices/chats';
import configReducer from '../../redux/slices/config';
import personalizationReducer from '../../redux/slices/personalization';
import toastsReducer from '../../redux/slices/toasts';
import userSettingsReducer from '../../redux/slices/userSettings';
import projectsReducer from '../../redux/slices/projects';

vi.mock('../../services/mcp-oauth-api', () => ({
  fetchMcpOAuthConnections: vi.fn(),
  disconnectMcpOAuth: vi.fn(),
  startMcpOAuthConnect: vi.fn(),
  verifyMcpOAuthConnected: vi.fn(),
  openMcpOAuthPopup: vi.fn(),
  reregisterMcpOAuth: vi.fn(),
}));

vi.mock('../../lib/role-utils', () => ({
  isPrivilegedUser: vi.fn(() => false),
}));

import {
  disconnectMcpOAuth,
  fetchMcpOAuthConnections,
  openMcpOAuthPopup,
  reregisterMcpOAuth,
  startMcpOAuthConnect,
  verifyMcpOAuthConnected,
} from '../../services/mcp-oauth-api';

import { isPrivilegedUser } from '../../lib/role-utils';

function renderWithDeveloperMode(ui: React.ReactElement) {
  const store = configureStore({
    reducer: {
      chats: chatsReducer,
      config: configReducer,
      personalization: personalizationReducer,
      toasts: toastsReducer,
      userSettings: userSettingsReducer,
      projects: projectsReducer,
    },
    preloadedState: {
      userSettings: {
        theme: 'dark' as const,
        debugMode: false,
        developerMode: true,
        alwaysAllowedTools: [],
        autoApproveAllTools: false,
        _userOverrides: {},
      },
      config: {
        branding: null,
        features: {
          debug_mode_default: false,
          auth_enabled: false,
          memory_enabled: true,
          mcp_dcr_enabled: true,
        },
        loading: false,
        error: null,
      },
    },
  });
  const result = render(
    <Provider store={store}>
      <MemoryRouter>{ui}</MemoryRouter>
    </Provider>,
  );
  return { ...result, store };
}

const connected: McpOAuthConnection = {
  mcp_name: 'smartsheet-mcp',
  auth_mode: 'oauth',
  description: 'Smartsheet tools',
  display_name: 'Smartsheet',
  connected: true,
};

const disconnected: McpOAuthConnection = {
  mcp_name: 'jira-mcp',
  auth_mode: 'dcr',
  description: 'Jira tools',
  display_name: 'Jira',
  connected: false,
};

describe('OAuthConnections', () => {
  beforeEach(() => {
    vi.mocked(fetchMcpOAuthConnections).mockReset();
    vi.mocked(disconnectMcpOAuth).mockReset();
    vi.mocked(startMcpOAuthConnect).mockReset();
    vi.mocked(openMcpOAuthPopup).mockReset();
    vi.mocked(verifyMcpOAuthConnected).mockReset();
    vi.mocked(reregisterMcpOAuth).mockReset();
    vi.mocked(isPrivilegedUser).mockReturnValue(false);
  });

  it('shows an empty state when no OAuth MCPs are configured', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([]);
    renderWithProviders(<OAuthConnections />);
    expect(
      await screen.findByText(/no oauth-connected services are configured/i),
    ).toBeInTheDocument();
  });

  it('lists connected and disconnected MCPs with matching actions', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([connected, disconnected]);
    renderWithProviders(<OAuthConnections />);

    expect(await screen.findByText('Smartsheet')).toBeInTheDocument();
    expect(screen.getByText('Jira')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /disconnect smartsheet/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /re-authenticate smartsheet/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /authenticate jira/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /disconnect jira/i })).not.toBeInTheDocument();
  });

  it('prefers display_name over description when present', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([
      { ...connected, display_name: 'Friendly Name', description: 'Long description' },
    ]);
    renderWithProviders(<OAuthConnections />);
    expect(await screen.findByText('Friendly Name')).toBeInTheDocument();
    expect(screen.queryByText('Long description')).not.toBeInTheDocument();
  });

  it('falls back to mcp_name when display_name is empty', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([
      { ...connected, display_name: '', mcp_name: 'smartsheet-mcp' },
    ]);
    renderWithProviders(<OAuthConnections />);
    expect(await screen.findByText('smartsheet-mcp')).toBeInTheDocument();
  });

  it('falls back to mcp_name when display_name is missing', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([
      { ...connected, display_name: undefined, description: 'Some description', mcp_name: 'raw-key' },
    ]);
    renderWithProviders(<OAuthConnections />);
    expect(await screen.findByText('raw-key')).toBeInTheDocument();
  });

  it('disconnects an MCP and refreshes status', async () => {
    vi.mocked(fetchMcpOAuthConnections)
      .mockResolvedValueOnce([connected])
      .mockResolvedValueOnce([{ ...connected, connected: false }]);
    vi.mocked(disconnectMcpOAuth).mockResolvedValue({
      mcp_name: 'smartsheet-mcp',
      connected: false,
    });

    renderWithProviders(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /disconnect smartsheet/i }));

    await waitFor(() => {
      expect(disconnectMcpOAuth).toHaveBeenCalledWith('smartsheet-mcp');
    });
    expect(await screen.findByRole('button', { name: /authenticate smartsheet/i })).toBeInTheDocument();
  });

  it('starts OAuth popup when Authenticate is clicked', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({
      authorize_url: 'https://oauth.example.com/auth',
    });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://oauth.example.com' });

    renderWithProviders(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));

    await waitFor(() => {
      expect(startMcpOAuthConnect).toHaveBeenCalledWith('jira-mcp');
      expect(openMcpOAuthPopup).toHaveBeenCalledWith('https://oauth.example.com/auth');
    });
  });

  it('refreshes status after mcp_oauth_done from an allowed origin', async () => {
    vi.mocked(fetchMcpOAuthConnections)
      .mockResolvedValueOnce([disconnected])
      .mockResolvedValue([{ ...disconnected, connected: true }]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({
      authorize_url: 'https://oauth.example.com/auth',
    });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://oauth.example.com' });
    vi.mocked(verifyMcpOAuthConnected).mockResolvedValue(true);

    renderWithProviders(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));

    fireEvent(
      window,
      new MessageEvent('message', {
        data: { type: 'mcp_oauth_done', mcp_name: 'jira-mcp' },
        origin: 'https://oauth.example.com',
      }),
    );

    expect(await screen.findByRole('button', { name: /disconnect jira/i })).toBeInTheDocument();
  });

  it('ignores mcp_oauth_done from an untrusted origin', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({
      authorize_url: 'https://oauth.example.com/auth',
    });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://oauth.example.com' });

    renderWithProviders(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));
    await waitFor(() => {
      expect(openMcpOAuthPopup).toHaveBeenCalled();
    });
    vi.mocked(fetchMcpOAuthConnections).mockClear();

    fireEvent(
      window,
      new MessageEvent('message', {
        data: { type: 'mcp_oauth_done', mcp_name: 'jira-mcp' },
        origin: 'https://evil.example.com',
      }),
    );

    await new Promise((r) => setTimeout(r, 50));
    expect(fetchMcpOAuthConnections).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /disconnect jira/i })).not.toBeInTheDocument();
  });

  it('refreshes status when the window regains focus after starting auth', async () => {
    vi.mocked(fetchMcpOAuthConnections)
      .mockResolvedValueOnce([disconnected])
      .mockResolvedValue([{ ...disconnected, connected: true }]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({
      authorize_url: 'https://oauth.example.com/auth',
    });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://oauth.example.com' });
    vi.mocked(verifyMcpOAuthConnected).mockResolvedValue(true);

    renderWithProviders(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));

    fireEvent(window, new Event('focus'));

    expect(await screen.findByRole('button', { name: /disconnect jira/i })).toBeInTheDocument();
  });

  it('shows an error when loading connections fails', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockRejectedValue(new Error('agent down'));
    renderWithProviders(<OAuthConnections />);
    expect(await screen.findByText(/agent down/i)).toBeInTheDocument();
  });

  it('hides Re-register button when developer mode is off', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    renderWithProviders(<OAuthConnections />);
    expect(await screen.findByText('Jira')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /re-register jira/i })).not.toBeInTheDocument();
  });

  it('hides Re-register button when user is not privileged', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(false);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    renderWithDeveloperMode(<OAuthConnections />);
    expect(await screen.findByText('Jira')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /re-register jira/i })).not.toBeInTheDocument();
  });

  it('shows Re-register button for DCR MCP when developer mode is on and user is privileged', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    renderWithDeveloperMode(<OAuthConnections />);
    expect(await screen.findByText('Jira')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /re-register jira/i })).toBeInTheDocument();
  });

  it('hides Re-register button for non-DCR (oauth) MCP even in developer mode', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([connected]);
    renderWithDeveloperMode(<OAuthConnections />);
    expect(await screen.findByText('Smartsheet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /re-register smartsheet/i })).not.toBeInTheDocument();
  });

  it('hides Re-register button when mcp_dcr_enabled feature flag is off', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    const store = configureStore({
      reducer: {
        chats: chatsReducer,
        config: configReducer,
        personalization: personalizationReducer,
        toasts: toastsReducer,
        userSettings: userSettingsReducer,
        projects: projectsReducer,
      },
      preloadedState: {
        userSettings: {
          theme: 'dark' as const,
          debugMode: false,
          developerMode: true,
          alwaysAllowedTools: [],
          autoApproveAllTools: false,
          _userOverrides: {},
        },
        config: {
          branding: null,
          features: {
            debug_mode_default: false,
            auth_enabled: false,
            memory_enabled: true,
            mcp_dcr_enabled: false,
          },
          loading: false,
          error: null,
        },
      },
    });
    render(
      <Provider store={store}>
        <MemoryRouter><OAuthConnections /></MemoryRouter>
      </Provider>,
    );
    expect(await screen.findByText('Jira')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /re-register jira/i })).not.toBeInTheDocument();
  });

  it('calls reregisterMcpOAuth and shows success toast', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(reregisterMcpOAuth).mockResolvedValue({
      mcp_name: 'jira-mcp',
      re_registered: true,
      client_id: 'new-client-id',
    });

    const { store } = renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /re-register jira/i }));

    await waitFor(() => {
      expect(reregisterMcpOAuth).toHaveBeenCalledWith('jira-mcp');
    });

    await waitFor(() => {
      const toasts = store.getState().toasts.toasts;
      expect(toasts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: 'Re-registered Jira', variant: 'success' }),
        ]),
      );
    });
  });
});

describe('OAuthConnections — error paths, polling and fallbacks', () => {
  beforeEach(() => {
    vi.mocked(fetchMcpOAuthConnections).mockReset();
    vi.mocked(disconnectMcpOAuth).mockReset();
    vi.mocked(startMcpOAuthConnect).mockReset();
    vi.mocked(openMcpOAuthPopup).mockReset();
    vi.mocked(reregisterMcpOAuth).mockReset();
    vi.mocked(isPrivilegedUser).mockReturnValue(false);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function toastTitles(store: ReturnType<typeof renderWithDeveloperMode>['store']) {
    return store.getState().toasts.toasts.map((t: { title: string; variant?: string }) => [t.title, t.variant]);
  }

  it('shows a loading status before connections arrive', () => {
    vi.mocked(fetchMcpOAuthConnections).mockReturnValue(new Promise(() => {}));
    renderWithProviders(<OAuthConnections />);
    expect(screen.getByRole('status')).toHaveTextContent(/loading oauth connections/i);
  });

  it('uses a generic message for non-Error load failures and Retry reloads', async () => {
    vi.mocked(fetchMcpOAuthConnections)
      .mockRejectedValueOnce('nope')
      .mockResolvedValueOnce([connected]);
    renderWithProviders(<OAuthConnections />);
    expect(await screen.findByText('Failed to load OAuth connections')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Smartsheet')).toBeInTheDocument();
    expect(fetchMcpOAuthConnections).toHaveBeenCalledTimes(2);
  });

  it('falls back to description when display_name and mcp_name are empty', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([
      { ...connected, display_name: '  ', mcp_name: '', description: '  Described  ' },
    ]);
    renderWithProviders(<OAuthConnections />);
    expect(await screen.findByText('Described')).toBeInTheDocument();
  });

  it('shows Re-register for a connected DCR MCP and calls the API', async () => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([{ ...disconnected, connected: true }]);
    vi.mocked(reregisterMcpOAuth).mockResolvedValue({
      mcp_name: 'jira-mcp',
      re_registered: true,
      client_id: 'c',
    });
    renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /re-register jira/i }));
    await waitFor(() => expect(reregisterMcpOAuth).toHaveBeenCalledWith('jira-mcp'));
    expect(screen.getByRole('button', { name: /disconnect jira/i })).toBeInTheDocument();
  });

  it.each([
    [new Error('rereg boom'), 'rereg boom'],
    ['x', 'Re-register failed'],
  ])('re-register failure (%s) shows error inline and as a danger toast', async (err, message) => {
    vi.mocked(isPrivilegedUser).mockReturnValue(true);
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(reregisterMcpOAuth).mockRejectedValue(err);
    const { store } = renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /re-register jira/i }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    // list stays rendered alongside the inline error
    expect(screen.getByText('Jira')).toBeInTheDocument();
    expect(toastTitles(store)).toContainEqual([message, 'danger']);
  });

  it.each([
    [new Error('disc boom'), 'disc boom'],
    [42, 'Disconnect failed'],
  ])('disconnect failure (%s) shows error and danger toast', async (err, message) => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([connected]);
    vi.mocked(disconnectMcpOAuth).mockRejectedValue(err);
    const { store } = renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /disconnect smartsheet/i }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(toastTitles(store)).toContainEqual([message, 'danger']);
  });

  it('disconnect success dispatches a success toast', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([connected]);
    vi.mocked(disconnectMcpOAuth).mockResolvedValue({ mcp_name: 'smartsheet-mcp', connected: false });
    const { store } = renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /disconnect smartsheet/i }));
    await waitFor(() => expect(toastTitles(store)).toContainEqual(['Disconnected Smartsheet', 'success']));
  });

  it.each([
    [new Error('connect boom'), 'connect boom'],
    [null, 'Connect failed'],
  ])('authenticate failure (%s) shows error and danger toast', async (err, message) => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(startMcpOAuthConnect).mockRejectedValue(err);
    const { store } = renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(toastTitles(store)).toContainEqual([message, 'danger']);
    expect(openMcpOAuthPopup).not.toHaveBeenCalled();
  });

  it('polls the popup and refreshes once it closes, toasting when connected', async () => {
    const popup = { closed: false } as Window;
    vi.mocked(fetchMcpOAuthConnections)
      .mockResolvedValueOnce([disconnected])
      .mockResolvedValue([{ ...disconnected, connected: true }]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({ authorize_url: 'https://o.example/a' });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://o.example', popup });

    const { store } = renderWithDeveloperMode(<OAuthConnections />);
    const btn = await screen.findByRole('button', { name: /authenticate jira/i });
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    await userEvent.click(btn);
    await waitFor(() => expect(setIntervalSpy).toHaveBeenCalled());
    const tick = setIntervalSpy.mock.calls[0][0] as () => void;
    expect(setIntervalSpy.mock.calls[0][1]).toBe(500);

    // still open: nothing happens
    act(() => tick());
    expect(fetchMcpOAuthConnections).toHaveBeenCalledTimes(1);

    (popup as { closed: boolean }).closed = true;
    act(() => tick());
    expect(clearIntervalSpy).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: /disconnect jira/i })).toBeInTheDocument();
    expect(toastTitles(store)).toContainEqual(['jira-mcp connected', 'success']);

    // after success, pending is cleared: another tick/focus does not refetch
    const calls = vi.mocked(fetchMcpOAuthConnections).mock.calls.length;
    act(() => tick());
    fireEvent(window, new Event('focus'));
    expect(fetchMcpOAuthConnections).toHaveBeenCalledTimes(calls);

    setIntervalSpy.mockRestore();
    clearIntervalSpy.mockRestore();
  });

  it('keeps waiting when refresh after auth shows the MCP still disconnected', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({ authorize_url: 'https://o.example/a' });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://o.example', popup: null as unknown as Window });

    const { store } = renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));
    await waitFor(() => expect(openMcpOAuthPopup).toHaveBeenCalled());

    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(fetchMcpOAuthConnections).toHaveBeenCalledTimes(2));
    // still pending -> focus again refetches
    fireEvent(window, new Event('focus'));
    await waitFor(() => expect(fetchMcpOAuthConnections).toHaveBeenCalledTimes(3));
    expect(toastTitles(store).some(([t]) => t === 'jira-mcp connected')).toBe(false);
  });

  it('ignores mcp_oauth_done for a different MCP than the pending one, and malformed messages', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({ authorize_url: 'https://o.example/a' });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://o.example', popup: null as unknown as Window });

    renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));
    await waitFor(() => expect(openMcpOAuthPopup).toHaveBeenCalled());
    vi.mocked(fetchMcpOAuthConnections).mockClear();

    const post = (data: unknown) =>
      fireEvent(window, new MessageEvent('message', { data, origin: window.location.origin }));
    post({ type: 'mcp_oauth_done', mcp_name: 'other-mcp' });
    post({ type: 'mcp_oauth_done' });
    post({ type: 'something' });
    post(null);

    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMcpOAuthConnections).not.toHaveBeenCalled();
  });

  it('focus without a pending auth does not refetch', async () => {
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    renderWithProviders(<OAuthConnections />);
    await screen.findByText('Jira');
    fireEvent(window, new Event('focus'));
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchMcpOAuthConnections).toHaveBeenCalledTimes(1);
  });

  it('clears an active popup poll on unmount', async () => {
    const popup = { closed: false } as Window;
    vi.mocked(fetchMcpOAuthConnections).mockResolvedValue([disconnected]);
    vi.mocked(startMcpOAuthConnect).mockResolvedValue({ authorize_url: 'https://o.example/a' });
    vi.mocked(openMcpOAuthPopup).mockReturnValue({ origin: 'https://o.example', popup });
    const { unmount } = renderWithDeveloperMode(<OAuthConnections />);
    await userEvent.click(await screen.findByRole('button', { name: /authenticate jira/i }));
    await waitFor(() => expect(openMcpOAuthPopup).toHaveBeenCalled());
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();
    clearIntervalSpy.mockRestore();
  });
});
