import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Provider } from 'react-redux';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createTestStore } from '../../test-utils/createTestStore';
import { addChat, updateStreamingState, type ChatItem } from '../../redux/slices/chats';
import { setBranding } from '../../redux/slices/config';
import { setProjects } from '../../redux/slices/projects';
import type { BrandingConfig } from '../../services/config.service';
import { AppLayout } from './AppLayout';
import type { SidebarChatItem } from '../../types/chat';

type CapturedSidebarProps = {
  userName: string;
  currentChatId?: string;
  chatHistory: SidebarChatItem[];
  tokenExpiry: Date;
  activeSubAgent: unknown;
  onNewChat: (projectId?: string) => void;
  onSelectChat: (id: string) => void;
  onDeleteChat: (id: string) => Promise<void>;
  onRenameChat: (id: string, title: string) => void;
  onDeleteProject: (id: string, options?: { keepThreads?: boolean }) => Promise<boolean>;
  onUnassignAll: (id: string) => Promise<boolean>;
};

const h = vi.hoisted(() => ({
  sidebarProps: null as unknown as CapturedSidebarProps,
  sidebarShouldThrow: false,
  shortcuts: null as null | { onNewChat: () => void; onOpenSettings: () => void; onToggleHelp: () => void },
  authCallback: undefined as undefined | null | (() => void),
  loadChats: vi.fn(),
  saveChats: vi.fn(),
  clearChats: vi.fn(),
  getAllThreadsByUserId: vi.fn(),
  getThreadState: vi.fn(),
  deleteThread: vi.fn(),
  getProjects: vi.fn(),
  getThreadsByProject: vi.fn(),
  deleteProject: vi.fn(),
  unassignAllThreads: vi.fn(),
  releaseStreamingManager: vi.fn(),
}));

vi.mock('../../hooks/useProjects', () => ({
  useProjects: () => ({
    sidebarProjects: [],
    createProject: vi.fn(),
    updateProject: vi.fn(),
    deleteProject: h.deleteProject,
    assignThreadToProject: vi.fn(),
    unassignAllThreads: h.unassignAllThreads,
  }),
}));

vi.mock('../../hooks/useKeyboardShortcuts', () => ({
  useKeyboardShortcuts: (opts: typeof h.shortcuts) => {
    h.shortcuts = opts;
  },
}));

vi.mock('../../services/authenticated-fetch', () => ({
  setAuthExpiredCallback: (cb: (() => void) | null) => {
    h.authCallback = cb;
  },
}));

vi.mock('../../services/chatStorage', () => ({
  chatStorage: {
    loadChats: h.loadChats,
    saveChats: h.saveChats,
    clearChats: h.clearChats,
  },
}));

vi.mock('../../services/agent-rest', () => ({
  getAllThreadsByUserId: h.getAllThreadsByUserId,
  getThreadState: h.getThreadState,
  deleteThread: h.deleteThread,
}));

vi.mock('../../services/projects-api', () => ({
  getProjects: h.getProjects,
  getThreadsByProject: h.getThreadsByProject,
}));

vi.mock('../../lib/streaming/streamingManagerRegistry', () => ({
  releaseStreamingManager: h.releaseStreamingManager,
}));

vi.mock('../KeyboardShortcutsDialog', () => ({
  KeyboardShortcutsDialog: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
    isOpen ? (
      <div role="dialog" aria-label="Keyboard shortcuts">
        <button type="button" onClick={onClose}>close-help</button>
      </div>
    ) : null,
}));

vi.mock('../SessionExpiredModal', () => ({
  SessionExpiredModal: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div role="alertdialog">Session expired</div> : null,
}));

vi.mock('../Sidebar', () => ({
  Sidebar: (props: CapturedSidebarProps) => {
    if (h.sidebarShouldThrow) throw new Error('sidebar boom');
    h.sidebarProps = props;
    return <div data-testid="sidebar">{props.userName}</div>;
  },
}));

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname}</div>;
}

function makeChat(overrides: Partial<ChatItem> & { id: string }): ChatItem {
  return {
    title: 'Chat',
    timestamp: '2026-01-01T00:00:00.000Z',
    preview: '',
    messages: [],
    historicalActivities: {},
    feedback: {},
    ...overrides,
  };
}

function renderLayout(
  store = createTestStore(),
  path = '/',
  children: React.ReactNode = <LocationProbe />,
) {
  const utils = render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[path]}>
        <AppLayout>{children}</AppLayout>
      </MemoryRouter>
    </Provider>,
  );
  return { store, ...utils };
}

const currentPath = () => screen.getByTestId('location').textContent;

const originalUserData = window.USER_DATA;

beforeEach(() => {
  vi.clearAllMocks();
  h.sidebarShouldThrow = false;
  h.loadChats.mockReturnValue([]);
  h.getAllThreadsByUserId.mockResolvedValue([]);
  h.getThreadState.mockResolvedValue([]);
  h.getProjects.mockResolvedValue([]);
  h.getThreadsByProject.mockResolvedValue([]);
  h.deleteThread.mockResolvedValue(true);
});

afterEach(() => {
  window.USER_DATA = originalUserData;
});

async function waitHydrated(store: ReturnType<typeof createTestStore>) {
  await waitFor(() => expect(store.getState().chats.threadsListHydrated).toBe(true));
}

describe('AppLayout — local storage bootstrap', () => {
  it('normalises stored timestamps of every shape and fills missing maps', async () => {
    let resolveHistory!: (v: unknown[]) => void;
    h.getAllThreadsByUserId.mockReturnValue(new Promise((r) => { resolveHistory = r; }));
    const validDate = new Date('2025-05-05T00:00:00.000Z');
    h.loadChats.mockReturnValue([
      { ...makeChat({ id: 'd' }), timestamp: validDate, historicalActivities: undefined, feedback: undefined },
      { ...makeChat({ id: 's' }), timestamp: '2025-06-06T00:00:00.000Z' },
      { ...makeChat({ id: 'n' }), timestamp: Date.UTC(2025, 6, 7) },
      { ...makeChat({ id: 'bad' }), timestamp: 'not-a-date' },
      { ...makeChat({ id: 'nan' }), timestamp: Number.NaN },
      { ...makeChat({ id: 'invalid' }), timestamp: new Date('x') },
    ]);
    const { store } = renderLayout();

    const byId = Object.fromEntries(store.getState().chats.chats.map((c) => [c.id, c]));
    expect(byId.d.timestamp).toBe('2025-05-05T00:00:00.000Z');
    expect(byId.d.historicalActivities).toEqual({});
    expect(byId.d.feedback).toEqual({});
    expect(byId.s.timestamp).toBe('2025-06-06T00:00:00.000Z');
    expect(byId.n.timestamp).toBe('2025-07-07T00:00:00.000Z');
    // Invalid values fall back to "now".
    for (const id of ['bad', 'nan', 'invalid']) {
      expect(Number.isNaN(new Date(byId[id].timestamp).getTime())).toBe(false);
    }
    expect(store.getState().chats.isLoadingThreads).toBe(true);
    expect(h.saveChats).toHaveBeenCalled();
    resolveHistory([]);
    await waitHydrated(store);
  });
});

describe('AppLayout — history reconciliation', () => {
  it('merges project threads with search results and warms the newest thread', async () => {
    h.getAllThreadsByUserId.mockResolvedValue([
      { id: 't1', messages: [], updatedAt: '2026-03-01T00:00:00.000Z' },
      { id: 't2', title: 'Kept title', messages: [], updatedAt: '2026-02-01T00:00:00.000Z', project_id: 'p0' },
    ]);
    h.getProjects.mockResolvedValue([{ project_id: 'p1' }, { project_id: 'p2' }]);
    h.getThreadsByProject.mockImplementation(async (pid: string) => {
      if (pid === 'p2') throw new Error('nope');
      return [
        { id: 't1', title: 'From project', messages: [], updatedAt: '2026-04-01T00:00:00.000Z', project_id: 'p1' },
        { id: 't2', title: 'Ignored', messages: [] },
      ];
    });
    h.getThreadState.mockResolvedValue([
      { type: 'ai', content: 'hi' },
      { type: 'human', content: 'x'.repeat(50) },
    ]);
    const { store } = renderLayout();
    await waitHydrated(store);

    const chats = store.getState().chats.chats;
    expect(chats.map((c) => c.id)).toEqual(['t1', 't2']);
    const t2 = chats.find((c) => c.id === 't2')!;
    expect(t2.title).toBe('Kept title');
    expect(t2.timestamp).toBe('2026-02-01T00:00:00.000Z');
    expect(t2.project_id).toBe('p0');
    expect(h.getAllThreadsByUserId).toHaveBeenCalledWith('test.user');
    expect(h.getThreadState).toHaveBeenCalledWith('t1');
    await waitFor(() => {
      const t1 = store.getState().chats.chats.find((c) => c.id === 't1')!;
      expect(t1.messages).toHaveLength(2);
      expect(t1.title).toBe(`${'x'.repeat(40)}...`);
      expect(t1.project_id).toBe('p1');
    });
  });

  it('falls back to plain history when the projects request fails', async () => {
    h.getProjects.mockRejectedValue(new Error('down'));
    h.getAllThreadsByUserId.mockResolvedValue([{ id: 'only', messages: [] }]);
    const { store } = renderLayout();
    await waitHydrated(store);
    const chat = store.getState().chats.chats[0];
    expect(chat.id).toBe('only');
    expect(chat.title).toBe('Chat');
    expect(chat.project_id).toBeNull();
  });

  it('uses the user id when no preferred username exists', async () => {
    window.USER_DATA = { sub: 'sub-123' } as typeof window.USER_DATA;
    const { store } = renderLayout();
    await waitHydrated(store);
    expect(h.getAllThreadsByUserId).toHaveBeenCalledWith('sub-123');
    expect(screen.getByTestId('sidebar')).toHaveTextContent('User');
  });

  it('applies backend titles/timestamps/projects to local placeholders but respects pending moves', async () => {
    const store = createTestStore();
    store.dispatch(addChat(makeChat({ id: 'a', title: 'New Chat', messages: [{ type: 'human', content: 'q' } as never] })));
    store.dispatch(addChat(makeChat({ id: 'b', title: 'Custom', project_id: 'local', _prevProjectId: 'old' })));
    h.getAllThreadsByUserId.mockResolvedValue([
      { id: 'a', title: 'Server A', updatedAt: '2026-05-01T00:00:00.000Z', project_id: 'pa', messages: [] },
      { id: 'b', title: 'Server B', messages: [], project_id: 'pb' },
    ]);
    renderLayout(store);
    await waitHydrated(store);

    const a = store.getState().chats.chats.find((c) => c.id === 'a')!;
    const b = store.getState().chats.chats.find((c) => c.id === 'b')!;
    expect(a).toMatchObject({ title: 'Server A', preview: 'Server A', timestamp: '2026-05-01T00:00:00.000Z', project_id: 'pa' });
    expect(b).toMatchObject({ title: 'Custom', project_id: 'local' });
    // b is the only empty backend chat, so it gets warmed; no messages -> no update.
    expect(h.getThreadState).toHaveBeenCalledWith('b');
  });

  it.each([
    ['short human message', [{ type: 'human', content: 'Hello' }], 'Hello'],
    ['no human message', [{ type: 'ai', content: 'only ai' }], 'Server title'],
  ])('derives the warmed chat title from %s', async (_label, msgs, expected) => {
    h.getAllThreadsByUserId.mockResolvedValue([{ id: 'w', title: 'Server title', messages: [] }]);
    h.getThreadState.mockResolvedValue(msgs);
    const { store } = renderLayout();
    await waitFor(() => {
      expect(store.getState().chats.chats[0]?.messages).toHaveLength(1);
    });
    expect(store.getState().chats.chats[0].title).toBe(expected);
  });

  it('defaults the warmed title to "Chat" when nothing else is available', async () => {
    h.getAllThreadsByUserId.mockResolvedValue([{ id: 'w', messages: [] }]);
    h.getThreadState.mockResolvedValue([{ type: 'human', content: '' }]);
    const { store } = renderLayout();
    await waitFor(() => expect(store.getState().chats.chats[0]?.messages).toHaveLength(1));
    expect(store.getState().chats.chats[0].title).toBe('Chat');
  });

  it('ignores a failed warm-up fetch', async () => {
    h.getAllThreadsByUserId.mockResolvedValue([{ id: 'w', title: 'T', messages: [] }]);
    h.getThreadState.mockRejectedValue(new Error('warm fail'));
    const { store } = renderLayout();
    await waitHydrated(store);
    expect(store.getState().chats.chats[0]).toMatchObject({ id: 'w', title: 'T', messages: [] });
  });

  it('clears storage when nothing survives reconciliation', async () => {
    const { store } = renderLayout();
    await waitHydrated(store);
    expect(h.clearChats).toHaveBeenCalled();
    expect(h.getThreadState).not.toHaveBeenCalled();
  });

  it('shows a warning toast when history loading fails', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.getAllThreadsByUserId.mockRejectedValue(new Error('500'));
    const { store } = renderLayout();
    await waitFor(() => {
      expect(store.getState().toasts.toasts.map((t) => t.title)).toContain('Failed to load chat history');
    });
    expect(store.getState().chats.isLoadingThreads).toBe(false);
    expect(store.getState().chats.threadsListHydrated).toBe(false);
    expect(err).toHaveBeenCalledWith('Failed to load user history:', expect.any(Error));
    err.mockRestore();
  });
});

describe('AppLayout — sidebar wiring', () => {
  it('passes user, chat previews, route chat id, sub-agent and token expiry to the sidebar', async () => {
    window.USER_DATA = { name: 'Named', expiresAt: '2030-01-01T00:00:00.000Z' } as unknown as typeof window.USER_DATA;
    let resolveHistory!: (v: unknown[]) => void;
    h.getAllThreadsByUserId.mockReturnValue(new Promise((r) => { resolveHistory = r; }));
    const store = createTestStore();
    store.dispatch(addChat(makeChat({
      id: 'c1',
      preview: 'stored preview',
      project_id: 'p1',
    })));
    store.dispatch(addChat(makeChat({
      id: 'c2',
      messages: [{ type: 'human', content: 'first message body' } as never],
    })));
    store.dispatch(updateStreamingState({
      chatId: 'c2',
      state: { activeSubAgent: { name: 'researcher' } as never },
    }));
    renderLayout(store, '/chat/c2');

    const p = h.sidebarProps;
    expect(p.userName).toBe('Named');
    expect(p.currentChatId).toBe('c2');
    expect(p.activeSubAgent).toEqual({ name: 'researcher' });
    expect(p.tokenExpiry.toISOString()).toBe('2030-01-01T00:00:00.000Z');
    const preview = Object.fromEntries(p.chatHistory.map((c) => [c.id, c.preview]));
    expect(preview.c1).toBe('stored preview');
    expect(preview.c2).toBe('first message body...');
    expect(p.chatHistory.find((c) => c.id === 'c1')?.project_id).toBe('p1');
    resolveHistory([]);
    await waitFor(() => expect(store.getState().chats.isLoadingThreads).toBe(false));
  });

  it('defaults token expiry to two hours ahead and route chat id to undefined', async () => {
    window.USER_DATA = { given_name: 'Giv' } as typeof window.USER_DATA;
    const before = Date.now();
    const { store } = renderLayout();
    await waitHydrated(store);
    const p = h.sidebarProps;
    expect(p.userName).toBe('Giv');
    expect(p.currentChatId).toBeUndefined();
    expect(p.activeSubAgent).toBeNull();
    const diff = p.tokenExpiry.getTime() - before;
    expect(diff).toBeGreaterThan(1.9 * 3600_000);
    expect(diff).toBeLessThan(2.1 * 3600_000);
  });

  it('navigates when a chat is selected', async () => {
    const { store } = renderLayout();
    await waitHydrated(store);
    act(() => h.sidebarProps.onSelectChat('xyz'));
    expect(currentPath()).toBe('/chat/xyz');
  });

  it('creates an unassigned chat from the sidebar new-chat button', async () => {
    const { store } = renderLayout();
    await waitHydrated(store);
    act(() => h.sidebarProps.onNewChat());
    const chat = store.getState().chats.chats[0];
    expect(chat).toMatchObject({ title: 'New Chat', preview: 'Start a new conversation', project_id: null });
    expect(currentPath()).toBe(`/chat/${chat.id}`);
  });

  it('creates a project chat and bumps the project thread count', async () => {
    const store = createTestStore();
    store.dispatch(setProjects([{
      project_id: 'p1', project_name: 'A', project_description: null, username: 'u',
      created_at: '', updated_at: '', thread_count: 3,
    }]));
    renderLayout(store);
    await waitHydrated(store);
    act(() => h.sidebarProps.onNewChat('p1'));
    expect(store.getState().chats.chats[0].project_id).toBe('p1');
    expect(store.getState().projects.projects[0].thread_count).toBe(4);
  });

  it('renames chats, defaulting blank titles to "Untitled Chat"', async () => {
    const store = createTestStore();
    store.dispatch(addChat(makeChat({ id: 'r' })));
    h.getAllThreadsByUserId.mockResolvedValue([{ id: 'r', messages: [] }]);
    renderLayout(store);
    await waitHydrated(store);
    act(() => h.sidebarProps.onRenameChat('r', '  Renamed  '));
    expect(store.getState().chats.chats[0].title).toBe('Renamed');
    act(() => h.sidebarProps.onRenameChat('r', '   '));
    expect(store.getState().chats.chats[0].title).toBe('Untitled Chat');
  });
});

describe('AppLayout — deleting chats', () => {
  async function setup(path: string, ids: string[]) {
    const store = createTestStore();
    ids.forEach((id) => store.dispatch(addChat(makeChat({ id }))));
    h.getAllThreadsByUserId.mockResolvedValue(ids.map((id) => ({ id, messages: [], title: id })));
    renderLayout(store, path);
    await waitHydrated(store);
    return store;
  }

  it('deletes the open chat and navigates to the next remaining chat', async () => {
    const store = await setup('/chat/a', ['a', 'b']);
    await act(() => h.sidebarProps.onDeleteChat('a'));
    expect(h.releaseStreamingManager).toHaveBeenCalledWith('a');
    expect(h.deleteThread).toHaveBeenCalledWith('a');
    expect(store.getState().toasts.toasts.map((t) => t.title)).toContain('Chat deleted');
    expect(currentPath()).toBe('/chat/b');
  });

  it('navigates home after deleting the last open chat', async () => {
    await setup('/chat/a', ['a']);
    await act(() => h.sidebarProps.onDeleteChat('a'));
    expect(currentPath()).toBe('/');
  });

  it('stays put when deleting a chat that is not open and warns on server failure', async () => {
    h.deleteThread.mockRejectedValue(new Error('net'));
    const store = await setup('/chat/b', ['a', 'b']);
    await act(() => h.sidebarProps.onDeleteChat('a'));
    expect(currentPath()).toBe('/chat/b');
    expect(store.getState().toasts.toasts.map((t) => t.title))
      .toContain('Chat cleared locally but server delete failed');
  });
});

describe('AppLayout — deleting projects', () => {
  async function setup(path: string) {
    const store = createTestStore();
    store.dispatch(addChat(makeChat({ id: 'in1', project_id: 'p1' })));
    store.dispatch(addChat(makeChat({ id: 'out', project_id: null })));
    h.getAllThreadsByUserId.mockResolvedValue([
      { id: 'in1', messages: [{ type: 'human', content: 'x' }], project_id: 'p1' },
      { id: 'out', messages: [{ type: 'human', content: 'y' }], project_id: null },
    ]);
    renderLayout(store, path);
    await waitHydrated(store);
    return store;
  }

  const toastTitles = (store: ReturnType<typeof createTestStore>) =>
    store.getState().toasts.toasts.map((t) => t.title);

  it('reports failure and keeps state', async () => {
    h.deleteProject.mockResolvedValue({ ok: false, deletedThreadIds: [], missing: false });
    const store = await setup('/project/p1');
    let result: boolean | undefined;
    await act(async () => { result = await h.sidebarProps.onDeleteProject('p1'); });
    expect(result).toBe(false);
    expect(toastTitles(store)).toContain('Failed to delete project');
    expect(currentPath()).toBe('/project/p1');
  });

  it.each([
    ['/project/p1', '/'],
    ['/chat/out', '/chat/out'],
  ])('keeps threads and handles navigation from %s', async (path, expected) => {
    h.deleteProject.mockResolvedValue({ ok: true, deletedThreadIds: [], missing: false });
    const store = await setup(path);
    let result: boolean | undefined;
    await act(async () => { result = await h.sidebarProps.onDeleteProject('p1', { keepThreads: true }); });
    expect(result).toBe(true);
    expect(h.deleteProject).toHaveBeenCalledWith('p1', { keepThreads: true });
    expect(toastTitles(store)).toContain('Project deleted. Conversations moved to Chats.');
    expect(currentPath()).toBe(expected);
  });

  it.each([
    ['/project/p1/settings', '/'],
    ['/', '/'],
  ])('unassigns local chats when the project is already missing (from %s)', async (path, expected) => {
    h.deleteProject.mockResolvedValue({ ok: true, deletedThreadIds: [], missing: true });
    const store = await setup(path);
    await act(async () => { await h.sidebarProps.onDeleteProject('p1'); });
    expect(store.getState().chats.chats.find((c) => c.id === 'in1')?.project_id).toBeNull();
    expect(currentPath()).toBe(expected);
  });

  it('hard-deletes project chats, leaves the open deleted chat and saves the rest', async () => {
    h.deleteProject.mockResolvedValue({ ok: true, deletedThreadIds: ['srv-only'], missing: false });
    const store = await setup('/chat/in1');
    h.saveChats.mockClear();
    await act(async () => { await h.sidebarProps.onDeleteProject('p1'); });
    expect(toastTitles(store)).toContain('Project deleted');
    expect(store.getState().chats.chats.map((c) => c.id)).toEqual(['out']);
    expect(h.releaseStreamingManager).toHaveBeenCalledWith('in1');
    expect(h.releaseStreamingManager).toHaveBeenCalledWith('srv-only');
    expect(h.saveChats).toHaveBeenCalledWith([expect.objectContaining({ id: 'out' })]);
    expect(currentPath()).toBe('/');
  });

  it('does not navigate when the open chat is unrelated to the deleted project', async () => {
    h.deleteProject.mockResolvedValue({ ok: true, deletedThreadIds: [], missing: false });
    await setup('/chat/out');
    await act(async () => { await h.sidebarProps.onDeleteProject('p1'); });
    expect(currentPath()).toBe('/chat/out');
  });
});

describe('AppLayout — unassign all', () => {
  it.each([
    [true, 'Conversations moved to Chats'],
    [false, 'Failed to unassign conversations'],
  ])('reports result %s with a toast', async (ok, title) => {
    h.unassignAllThreads.mockResolvedValue(ok);
    const { store } = renderLayout();
    await waitHydrated(store);
    let result: boolean | undefined;
    await act(async () => { result = await h.sidebarProps.onUnassignAll('p1'); });
    expect(result).toBe(ok);
    expect(h.unassignAllThreads).toHaveBeenCalledWith('p1');
    expect(store.getState().toasts.toasts.map((t) => t.title)).toContain(title);
  });
});

describe('AppLayout — chrome', () => {
  it('wires keyboard shortcuts to navigation and the help dialog', async () => {
    const user = userEvent.setup();
    const { store } = renderLayout(createTestStore(), '/chat/a');
    await waitHydrated(store);
    act(() => h.shortcuts!.onOpenSettings());
    expect(currentPath()).toBe('/settings');
    act(() => h.shortcuts!.onNewChat());
    expect(currentPath()).toBe('/');
    act(() => h.shortcuts!.onToggleHelp());
    expect(screen.getByRole('dialog', { name: 'Keyboard shortcuts' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'close-help' }));
    expect(screen.queryByRole('dialog', { name: 'Keyboard shortcuts' })).not.toBeInTheDocument();
  });

  it('opens the session-expired modal from the auth callback and unregisters on unmount', async () => {
    const { store, unmount } = renderLayout();
    await waitHydrated(store);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    act(() => h.authCallback!());
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Session expired');
    unmount();
    expect(h.authCallback).toBeNull();
  });

  it('shows the default logo and agent name, then custom branding', async () => {
    const { store } = renderLayout();
    await waitHydrated(store);
    expect(screen.getByText('TestAgent')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Logo' })).not.toBeInTheDocument();
    act(() => {
      store.dispatch(setBranding({ logo_url: '/logo.png', title: '' } as BrandingConfig));
    });
    expect(screen.getByRole('img', { name: 'Logo' })).toHaveAttribute('src', '/logo.png');
    act(() => {
      store.dispatch(setBranding({ logo_url: '/logo.png', title: 'Acme' } as BrandingConfig));
    });
    expect(screen.getByRole('img', { name: 'Acme' })).toBeInTheDocument();
    expect(screen.getByText('Acme')).toBeInTheDocument();
  });

  it('falls back to "Agent" when no branding or app name exists', async () => {
    const originalApp = window.APP_DATA;
    window.APP_DATA = undefined as unknown as typeof window.APP_DATA;
    try {
      const { store } = renderLayout();
      await waitHydrated(store);
      expect(screen.getByText('Agent')).toBeInTheDocument();
    } finally {
      window.APP_DATA = originalApp;
    }
  });

  it('toggles the sidebar open state', async () => {
    const user = userEvent.setup();
    const { store } = renderLayout();
    await waitHydrated(store);
    const toggle = screen.getByRole('button', { name: 'Toggle sidebar' });
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
  });

  it('contains sidebar and main-content crashes in their own error boundaries', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.sidebarShouldThrow = true;
    function Boom(): React.ReactElement {
      throw new Error('main boom');
    }
    const { store } = renderLayout(createTestStore(), '/', <Boom />);
    await waitHydrated(store);
    expect(err).toHaveBeenCalledWith('Sidebar error:', expect.objectContaining({ message: 'sidebar boom' }), expect.anything());
    expect(err).toHaveBeenCalledWith('Main content error:', expect.objectContaining({ message: 'main boom' }), expect.anything());
    expect(screen.queryByTestId('sidebar')).not.toBeInTheDocument();
    err.mockRestore();
  });
});
