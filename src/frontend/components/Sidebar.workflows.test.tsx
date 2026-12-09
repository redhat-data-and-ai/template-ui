import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router-dom';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createTestStore } from '../test-utils/createTestStore';
import { setFeatures } from '../redux/slices/config';
import type { SidebarChatItem } from '../types/chat';
import { Sidebar } from './Sidebar';

const mockNavigate = vi.fn();

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

const baseProps = {
  onNewChat: vi.fn(),
  onSelectChat: vi.fn(),
  onDeleteChat: vi.fn(),
  onRenameChat: vi.fn(),
};

type AppDataWindow = Window & { APP_DATA?: Record<string, unknown> };

function setUserRole(role: string) {
  const appWindow = window as AppDataWindow;
  appWindow.APP_DATA = { ...appWindow.APP_DATA, userRole: role };
}

function renderSidebar(
  props: Partial<React.ComponentProps<typeof Sidebar>> & { chatHistory?: SidebarChatItem[] },
  { workflowsEnabled = false, path = '/chat' }: { workflowsEnabled?: boolean; path?: string } = {},
) {
  const store = createTestStore();
  store.dispatch(
    setFeatures({
      debug_mode_default: false,
      auth_enabled: true,
      memory_enabled: true,
      temporal_support_enabled: workflowsEnabled,
    }),
  );
  return render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[path]}>
        <Sidebar {...baseProps} chatHistory={[]} {...props} />
      </MemoryRouter>
    </Provider>,
  );
}

function wfRun(
  id: string,
  workflowName: string,
  status: string | null = null,
): SidebarChatItem {
  return {
    id,
    title: `Run ${id}`,
    preview: '',
    timestamp: new Date('2026-03-04T10:05:00Z'),
    source: 'temporal_workflow',
    workflow_name: workflowName,
    workflow_status: status,
  };
}

describe('Sidebar — Manage Schedules link', () => {
  const originalAppData = (window as AppDataWindow).APP_DATA;

  beforeEach(() => {
    mockNavigate.mockReset();
  });

  afterEach(() => {
    (window as AppDataWindow).APP_DATA = originalAppData;
  });

  it('is shown to privileged users when workflows are enabled and navigates on click', async () => {
    const user = userEvent.setup();
    setUserRole('admins');
    renderSidebar({}, { workflowsEnabled: true });

    expect(screen.getByText('Workflow Schedules')).toBeInTheDocument();
    const link = screen.getByRole('button', { name: /manage schedules/i });
    expect(link.className).toMatch(/text-foreground\/70/);

    await user.click(link);
    expect(mockNavigate).toHaveBeenCalledWith('/workflows');
  });

  it('is highlighted when the workflows page is the current route', () => {
    setUserRole('owners');
    renderSidebar({}, { workflowsEnabled: true, path: '/workflows' });

    const link = screen.getByRole('button', { name: /manage schedules/i });
    expect(link.className).toMatch(/bg-secondary text-foreground/);
    expect(link.className).not.toMatch(/text-foreground\/70/);
  });

  it('is hidden from non-privileged users', () => {
    setUserRole('viewers');
    renderSidebar({}, { workflowsEnabled: true });

    expect(screen.queryByRole('button', { name: /manage schedules/i })).not.toBeInTheDocument();
  });

  it('is hidden when workflows are disabled', () => {
    setUserRole('admins');
    renderSidebar({}, { workflowsEnabled: false });

    expect(screen.queryByRole('button', { name: /manage schedules/i })).not.toBeInTheDocument();
  });
});

describe('Sidebar — workflow runs', () => {
  it('does not render the workflow runs list when there are no workflow chats', () => {
    renderSidebar({
      chatHistory: [
        { id: 'c1', title: 'Plain', preview: '', timestamp: new Date() },
      ],
    });

    expect(screen.queryByRole('list', { name: /workflow runs/i })).not.toBeInTheDocument();
    expect(screen.getByText('Plain')).toBeInTheDocument();
  });

  it('groups runs by workflow name in code-unit order and keeps them out of Chats', () => {
    renderSidebar({
      chatHistory: [
        wfRun('r1', 'beta'),
        wfRun('r2', 'Zeta'),
        wfRun('r3', 'alpha'),
        wfRun('r4', 'beta'),
        { id: 'c1', title: 'Plain', preview: '', timestamp: new Date() },
      ],
    });

    const runsList = screen.getByRole('list', { name: /workflow runs/i });
    const toggles = within(runsList).getAllByRole('button', { name: /^expand /i });
    // Default sort order: uppercase sorts before lowercase.
    expect(toggles.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Expand Zeta',
      'Expand alpha',
      'Expand beta',
    ]);

    const betaRow = toggles[2].closest('li') as HTMLElement;
    expect(within(betaRow).getByText('2')).toBeInTheDocument();

    const chats = screen.getByRole('list', { name: /chat history/i });
    expect(within(chats).getByText('Plain')).toBeInTheDocument();
    expect(within(chats).queryByText(/Run r/)).not.toBeInTheDocument();
  });

  it('treats a temporal chat without a workflow name as a regular chat', () => {
    renderSidebar({
      chatHistory: [
        { ...wfRun('r1', 'ignored'), workflow_name: null, title: 'Orphan run' },
      ],
    });

    expect(screen.queryByRole('list', { name: /workflow runs/i })).not.toBeInTheDocument();
    const chats = screen.getByRole('list', { name: /chat history/i });
    expect(within(chats).getByText('Orphan run')).toBeInTheDocument();
  });

  it('caps the displayed run count at 20+', () => {
    const runs = Array.from({ length: 20 }, (_, i) => wfRun(`r${i}`, 'nightly'));
    renderSidebar({ chatHistory: runs });

    const toggle = screen.getByRole('button', { name: 'Expand nightly' });
    expect(within(toggle.closest('li') as HTMLElement).getByText('20+')).toBeInTheDocument();
  });

  it('is collapsed by default and toggles open and closed', async () => {
    const user = userEvent.setup();
    renderSidebar({ chatHistory: [wfRun('r1', 'nightly', 'success')] });

    const toggle = screen.getByRole('button', { name: 'Expand nightly' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('list', { name: 'nightly runs' })).not.toBeInTheDocument();

    await user.click(toggle);
    const collapse = screen.getByRole('button', { name: 'Collapse nightly' });
    expect(collapse).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('list', { name: 'nightly runs' })).toBeInTheDocument();

    await user.click(collapse);
    expect(screen.getByRole('button', { name: 'Expand nightly' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'nightly runs' })).not.toBeInTheDocument();
  });

  it('auto-expands the workflow containing the current chat and marks it active', () => {
    renderSidebar({
      chatHistory: [wfRun('r1', 'nightly'), wfRun('r2', 'nightly')],
      currentChatId: 'r2',
    });

    const list = screen.getByRole('list', { name: 'nightly runs' });
    const buttons = within(list).getAllByRole('button', { name: /mar/i });
    const runButtons = buttons.filter((b) => !b.getAttribute('aria-label'));
    expect(runButtons).toHaveLength(2);
    expect(runButtons[0]).not.toHaveAttribute('aria-current');
    expect(runButtons[1]).toHaveAttribute('aria-current', 'page');
    expect(runButtons[1].closest('li')?.className).toMatch(/bg-secondary/);
  });

  it('shows a status icon and colour per run status', () => {
    renderSidebar({
      chatHistory: [
        wfRun('r1', 'nightly', 'failed'),
        wfRun('r2', 'nightly', 'success'),
        wfRun('r3', 'nightly', 'running'),
      ],
      currentChatId: 'r1',
    });

    const list = screen.getByRole('list', { name: 'nightly runs' });
    const failed = within(list).getByText('✗');
    const success = within(list).getByText('✓');
    const pending = within(list).getByText('●');
    expect(failed.className).toMatch(/text-red-400/);
    expect(success.className).toMatch(/text-green-400/);
    expect(pending.className).toMatch(/text-muted-foreground/);
  });

  it('selects a run when clicked', async () => {
    const user = userEvent.setup();
    const onSelectChat = vi.fn();
    renderSidebar({
      chatHistory: [wfRun('r1', 'nightly'), wfRun('r2', 'nightly')],
      currentChatId: 'r1',
      onSelectChat,
    });

    const list = screen.getByRole('list', { name: 'nightly runs' });
    const runButtons = within(list)
      .getAllByRole('button')
      .filter((b) => !b.getAttribute('aria-label'));
    await user.click(runButtons[1]);
    expect(onSelectChat).toHaveBeenCalledWith('r2');
  });

  it('deletes a run after confirmation without selecting it', async () => {
    const user = userEvent.setup();
    const onSelectChat = vi.fn();
    const onDeleteChat = vi.fn();
    renderSidebar({
      chatHistory: [wfRun('r1', 'nightly')],
      currentChatId: 'r1',
      onSelectChat,
      onDeleteChat,
    });

    await user.click(screen.getByRole('button', { name: /delete workflow run/i }));
    expect(onSelectChat).not.toHaveBeenCalled();

    await screen.findByRole('dialog', { name: /delete chat/i });
    await user.click(screen.getByRole('button', { name: /^delete$/i }));
    await waitFor(() => {
      expect(onDeleteChat).toHaveBeenCalledWith('r1');
    });
  });
});
