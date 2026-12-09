import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { screen, waitFor, fireEvent, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../test-utils/render';
import { Sidebar } from './Sidebar';
import type { SidebarChatItem, SidebarProject } from '../types/chat';
import type { AgentHealthStatus } from '../hooks/useAgentHealth';

const mockNavigate = vi.fn();
const mockLogout = vi.fn();
const health: { status: AgentHealthStatus } = { status: 'unknown' };

vi.mock('react-router-dom', async () => {
  const actual = await vi.importActual<typeof import('react-router-dom')>('react-router-dom');
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../services/logout', () => ({
  logout: () => mockLogout(),
}));

vi.mock('../hooks/useAgentHealth', () => ({
  useAgentHealth: () => ({ status: health.status, lastChecked: null }),
}));

function chat(id: string, title: string, extra: Partial<SidebarChatItem> = {}): SidebarChatItem {
  return { id, title, timestamp: new Date('2026-01-01'), preview: `preview ${id}`, ...extra };
}

const alpha: SidebarProject = { id: 'p1', name: 'Alpha', description: 'desc', threadCount: 1 };
const beta: SidebarProject = { id: 'p2', name: 'Beta', description: null, threadCount: 0 };

function baseProps() {
  return {
    chatHistory: [] as SidebarChatItem[],
    onNewChat: vi.fn(),
    onSelectChat: vi.fn(),
    onDeleteChat: vi.fn(),
    onRenameChat: vi.fn(),
  };
}

function makeDataTransfer() {
  const data: Record<string, string> = {};
  return {
    setData: (k: string, v: string) => {
      data[k] = v;
    },
    getData: (k: string) => data[k] ?? '',
    effectAllowed: '',
    dropEffect: '',
  };
}

beforeEach(() => {
  mockNavigate.mockReset();
  mockLogout.mockReset();
  health.status = 'unknown';
});

describe('Sidebar — basics', () => {
  it('shows empty states, default user initial and starts a new chat', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(<Sidebar {...props} />);

    expect(screen.getByText('No projects yet')).toBeInTheDocument();
    expect(screen.getByText('No chats yet')).toBeInTheDocument();
    expect(screen.getByText('User')).toBeInTheDocument();
    expect(screen.getByText('U')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create project/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Search chat threads')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Start new chat' }));
    expect(props.onNewChat).toHaveBeenCalledWith();
  });

  it('shows the user initial uppercased and navigates to settings / logs out', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Sidebar {...baseProps()} userName="jane" />);

    expect(screen.getByText('J')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Open settings' }));
    expect(mockNavigate).toHaveBeenCalledWith('/settings');
    await user.click(screen.getByRole('button', { name: 'Log out' }));
    expect(mockLogout).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['healthy', 'Agent: healthy', 'bg-green-500'],
    ['unhealthy', 'Agent: offline', 'bg-red-500'],
    ['unknown', 'Agent: unknown', 'bg-gray-400'],
  ] as const)('renders agent health %s', (status, text, cls) => {
    health.status = status;
    renderWithProviders(<Sidebar {...baseProps()} />);
    const label = screen.getByText(text);
    expect(label).toBeInTheDocument();
    const dot = label.previousElementSibling as HTMLElement;
    expect(dot.className).toContain(cls);
  });
});

describe('Sidebar — chat rows', () => {
  const chats = [
    chat('c1', 'Research thread'),
    chat('c2', 'Budget planning'),
    chat('c3', 'Travel notes', { preview: 'paris itinerary' }),
    chat('c4', 'Recipes'),
  ];

  it('filters chats by title and preview via search, and shows no-unassigned message', async () => {
    const user = userEvent.setup();
    renderWithProviders(<Sidebar {...baseProps()} chatHistory={chats} />);

    const search = screen.getByRole('textbox', { name: /search chat threads/i });
    await user.type(search, 'PARIS');
    const list = screen.getByRole('list', { name: 'Chat history' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByText('Travel notes')).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'budget');
    expect(screen.getByText('Budget planning')).toBeInTheDocument();
    expect(screen.queryByText('Recipes')).not.toBeInTheDocument();

    await user.clear(search);
    await user.type(search, 'zzz');
    expect(screen.getByText('No unassigned chats')).toBeInTheDocument();

    await user.clear(search);
    await user.type(search, '   ');
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
  });

  it('selects a chat and marks the active one with its sub-agent label', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(
      <Sidebar
        {...props}
        chatHistory={chats.slice(0, 2)}
        currentChatId="c1"
        activeSubAgent={{ name: 'researcher' } as never}
      />,
    );

    const active = screen.getByRole('button', { name: /research thread/i, current: 'page' });
    expect(active).toHaveTextContent('researcher');
    expect(screen.getByRole('button', { name: 'Budget planning' })).not.toHaveAttribute(
      'aria-current',
    );

    await user.click(screen.getByRole('button', { name: 'Budget planning' }));
    expect(props.onSelectChat).toHaveBeenCalledWith('c2');
  });

  it('renames on Enter with trimmed title', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(<Sidebar {...props} chatHistory={[chats[0]]} />);

    await user.click(screen.getByRole('button', { name: 'Rename chat: Research thread' }));
    const input = screen.getByRole('textbox', { name: 'Rename chat: Research thread' });
    expect(input).toHaveValue('Research thread');
    expect(input.closest('li')).toHaveAttribute('draggable', 'false');
    await user.clear(input);
    await user.type(input, '  New name  {Enter}');
    expect(props.onRenameChat).toHaveBeenCalledWith('c1', 'New name');
    expect(
      screen.queryByRole('textbox', { name: 'Rename chat: Research thread' }),
    ).not.toBeInTheDocument();
  });

  it('cancels rename on Escape and ignores blank titles on blur', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(<Sidebar {...props} chatHistory={[chats[0]]} />);

    await user.click(screen.getByRole('button', { name: 'Rename chat: Research thread' }));
    await user.type(screen.getByRole('textbox', { name: /rename chat/i }), 'x{Escape}');
    expect(screen.queryByRole('textbox', { name: /rename chat/i })).not.toBeInTheDocument();
    expect(props.onRenameChat).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Rename chat: Research thread' }));
    const input = screen.getByRole('textbox', { name: /rename chat/i });
    await user.clear(input);
    await user.type(input, '   ');
    fireEvent.blur(input);
    expect(props.onRenameChat).not.toHaveBeenCalled();
    expect(screen.queryByRole('textbox', { name: /rename chat/i })).not.toBeInTheDocument();
  });

  it('saves rename on blur when title is non-empty', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(<Sidebar {...props} chatHistory={[chats[0]]} />);

    await user.click(screen.getByRole('button', { name: 'Rename chat: Research thread' }));
    const input = screen.getByRole('textbox', { name: /rename chat/i });
    await user.type(input, '!');
    fireEvent.blur(input);
    expect(props.onRenameChat).toHaveBeenCalledWith('c1', 'Research thread!');
  });

  it('deletes a chat after confirmation, and cancel does nothing', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(<Sidebar {...props} chatHistory={[chats[0]]} />);

    await user.click(screen.getByRole('button', { name: 'Delete chat: Research thread' }));
    let dialog = await screen.findByRole('dialog', { name: /delete chat confirmation/i });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(props.onDeleteChat).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Delete chat: Research thread' }));
    dialog = await screen.findByRole('dialog', { name: /delete chat confirmation/i });
    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(props.onDeleteChat).toHaveBeenCalledWith('c1');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('closes the add-to-project menu when the toggle is clicked again', async () => {
    const user = userEvent.setup();
    const onAssignThread = vi.fn().mockResolvedValue(true);
    renderWithProviders(
      <Sidebar
        {...baseProps()}
        chatHistory={[chats[0]]}
        projects={[beta]}
        onAssignThread={onAssignThread}
      />,
    );

    const toggle = screen.getByRole('button', { name: 'Add to project: Research thread' });
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('menuitem', { name: 'Beta' })).toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'false');

    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(toggle).toHaveAttribute('aria-expanded', 'false'));
    expect(onAssignThread).not.toHaveBeenCalled();
  });

  it('offers no assign controls without onAssignThread', () => {
    renderWithProviders(
      <Sidebar
        {...baseProps()}
        chatHistory={[chat('c1', 'Research thread', { project_id: 'p1' })]}
        currentChatId="c1"
        projects={[alpha]}
      />,
    );
    // Active chat inside project auto-expands it
    expect(screen.getByRole('list', { name: 'Alpha chats' })).toHaveTextContent(
      'Research thread',
    );
    expect(screen.getByRole('button', { name: 'Collapse Alpha' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(screen.queryByRole('button', { name: /unassign chat/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add to project/i })).not.toBeInTheDocument();
  });
});

describe('Sidebar — projects', () => {
  it('expands/collapses a project, shows "No chats", navigates and starts a project chat', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(<Sidebar {...props} projects={[beta]} />);

    await user.click(screen.getByRole('button', { name: 'Expand Beta' }));
    expect(screen.getByRole('list', { name: 'Beta chats' })).toHaveTextContent('No chats');
    await user.click(screen.getByRole('button', { name: 'Collapse Beta' }));
    expect(screen.queryByRole('list', { name: 'Beta chats' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Beta\s*0$/ }));
    expect(mockNavigate).toHaveBeenCalledWith('/project/p2');

    await user.click(screen.getByRole('button', { name: 'New chat in Beta' }));
    expect(props.onNewChat).toHaveBeenCalledWith('p2');

    expect(screen.queryByRole('button', { name: /edit project/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /delete project/i })).not.toBeInTheDocument();
  });

  it('edits a project via the modal with prefilled values', async () => {
    const user = userEvent.setup();
    const onUpdateProject = vi.fn().mockResolvedValue(true);
    renderWithProviders(
      <Sidebar {...baseProps()} projects={[alpha, beta]} onUpdateProject={onUpdateProject} />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit project: Alpha' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit Project' });
    const nameInput = dialog.querySelector('#project-name') as HTMLInputElement;
    expect(nameInput).toHaveValue('Alpha');
    expect(dialog.querySelector('#project-desc')).toHaveValue('desc');

    // Keeping own name is not a conflict
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(onUpdateProject).toHaveBeenCalledWith('p1', 'Alpha', 'desc'));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit Project' })).not.toBeInTheDocument(),
    );
  });

  it('keeps edit modal open when update returns false and rejects a name taken by another project', async () => {
    const user = userEvent.setup();
    const onUpdateProject = vi.fn().mockResolvedValue(false);
    renderWithProviders(
      <Sidebar {...baseProps()} projects={[alpha, beta]} onUpdateProject={onUpdateProject} />,
    );

    await user.click(screen.getByRole('button', { name: 'Edit project: Beta' }));
    const dialog = await screen.findByRole('dialog', { name: 'Edit Project' });
    expect(dialog.querySelector('#project-desc')).toHaveValue('');
    const nameInput = dialog.querySelector('#project-name') as HTMLInputElement;

    await user.clear(nameInput);
    await user.type(nameInput, 'alpha');
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/already exists/i);
    expect(onUpdateProject).not.toHaveBeenCalled();

    await user.clear(nameInput);
    await user.type(nameInput, 'Gamma');
    await user.click(within(dialog).getByRole('button', { name: /^save$/i }));
    await waitFor(() => expect(onUpdateProject).toHaveBeenCalledWith('p2', 'Gamma', ''));
    expect(screen.getByRole('dialog', { name: 'Edit Project' })).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: /cancel/i }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Edit Project' })).not.toBeInTheDocument(),
    );
  });

  it('cancels project deletion and hides unassign option when project has no chats', async () => {
    const user = userEvent.setup();
    const onDeleteProject = vi.fn();
    renderWithProviders(
      <Sidebar {...baseProps()} projects={[beta]} onDeleteProject={onDeleteProject} />,
    );

    await user.click(screen.getByRole('button', { name: 'Delete project: Beta' }));
    const dialog = await screen.findByRole('dialog', { name: /delete project confirmation/i });
    expect(within(dialog).queryByRole('button', { name: /unassign and delete/i })).toBeNull();
    expect(dialog).not.toHaveTextContent(/to keep the conversations/i);
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onDeleteProject).not.toHaveBeenCalled();
  });

  it('keeps the dialog open when unassign-and-delete fails and disables buttons while busy', async () => {
    const user = userEvent.setup();
    let resolve!: (v: boolean) => void;
    const onDeleteProject = vi.fn(
      () =>
        new Promise<boolean>((r) => {
          resolve = r;
        }),
    );
    renderWithProviders(
      <Sidebar {...baseProps()} projects={[alpha]} onDeleteProject={onDeleteProject} />,
    );

    await user.click(screen.getByRole('button', { name: 'Delete project: Alpha' }));
    const dialog = await screen.findByRole('dialog', { name: /delete project confirmation/i });
    await user.click(within(dialog).getByRole('button', { name: /unassign and delete/i }));
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled(),
    );
    // Escape while busy should not close
    await user.keyboard('{Escape}');
    expect(screen.getByRole('dialog', { name: /delete project confirmation/i })).toBeInTheDocument();

    resolve(false);
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).not.toBeDisabled(),
    );
    expect(onDeleteProject).toHaveBeenCalledWith('p1', { keepThreads: true });
    expect(screen.getByRole('dialog', { name: /delete project confirmation/i })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('unassign-all: keeps dialog on failure, closes on cancel and escape', async () => {
    const user = userEvent.setup();
    const onUnassignAll = vi.fn().mockResolvedValue(false);
    renderWithProviders(
      <Sidebar {...baseProps()} projects={[alpha]} onUnassignAll={onUnassignAll} />,
    );

    await user.click(screen.getByRole('button', { name: 'Unassign all chats from Alpha' }));
    const dialog = await screen.findByRole('dialog', { name: /unassign all conversations/i });
    await user.click(within(dialog).getByRole('button', { name: 'Unassign' }));
    await waitFor(() => expect(onUnassignAll).toHaveBeenCalledWith('p1'));
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).not.toBeDisabled(),
    );
    expect(screen.getByRole('dialog', { name: /unassign all conversations/i })).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: 'Unassign all chats from Alpha' }));
    await screen.findByRole('dialog', { name: /unassign all conversations/i });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('closes the chat delete dialog on Escape', async () => {
    const user = userEvent.setup();
    const props = baseProps();
    renderWithProviders(<Sidebar {...props} chatHistory={[chat('c1', 'One')]} />);
    await user.click(screen.getByRole('button', { name: 'Delete chat: One' }));
    await screen.findByRole('dialog', { name: /delete chat confirmation/i });
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(props.onDeleteChat).not.toHaveBeenCalled();
  });
});

describe('Sidebar — drag and drop', () => {
  it('drags an unassigned chat onto a project and back to Chats', async () => {
    const onAssignThread = vi.fn().mockResolvedValue(true);
    renderWithProviders(
      <Sidebar
        {...baseProps()}
        chatHistory={[chat('c1', 'Movable')]}
        projects={[beta]}
        onAssignThread={onAssignThread}
      />,
    );

    const row = screen.getByRole('button', { name: 'Movable' }).closest('li') as HTMLElement;
    const dataTransfer = makeDataTransfer();
    fireEvent.dragStart(row, { dataTransfer });
    await waitFor(() => expect(row.className).toContain('opacity-50'));

    const projectZone = screen
      .getByRole('button', { name: 'Expand Beta' })
      .closest('li')!.firstElementChild as HTMLElement;
    fireEvent.dragOver(projectZone, { dataTransfer });
    await waitFor(() => expect(projectZone.className).toContain('ring-2'));
    fireEvent.dragLeave(projectZone, { dataTransfer, relatedTarget: null });
    await waitFor(() => expect(projectZone.className).not.toContain('ring-2'));

    fireEvent.dragOver(projectZone, { dataTransfer });
    fireEvent.drop(projectZone, { dataTransfer });
    await waitFor(() => expect(onAssignThread).toHaveBeenCalledWith('c1', 'p2'));
    expect(row.className).not.toContain('opacity-50');

    const chatsZone = screen.getByText('Chats').parentElement!.parentElement as HTMLElement;
    fireEvent.dragStart(row, { dataTransfer });
    fireEvent.dragOver(chatsZone, { dataTransfer });
    await waitFor(() => expect(chatsZone.className).toContain('ring-2'));
    fireEvent.drop(chatsZone, { dataTransfer });
    await waitFor(() => expect(onAssignThread).toHaveBeenCalledWith('c1', null));

    fireEvent.dragStart(row, { dataTransfer });
    fireEvent.dragEnd(row, { dataTransfer });
    await waitFor(() => expect(row.className).not.toContain('opacity-50'));
  });

  it('drop without onAssignThread is a no-op', async () => {
    renderWithProviders(
      <Sidebar {...baseProps()} chatHistory={[chat('c1', 'Movable')]} projects={[beta]} />,
    );
    const row = screen.getByRole('button', { name: 'Movable' }).closest('li') as HTMLElement;
    const dataTransfer = makeDataTransfer();
    fireEvent.dragStart(row, { dataTransfer });
    const projectZone = screen
      .getByRole('button', { name: 'Expand Beta' })
      .closest('li')!.firstElementChild as HTMLElement;
    fireEvent.drop(projectZone, { dataTransfer });
    await waitFor(() => expect(row.className).not.toContain('opacity-50'));
    expect(screen.getByRole('list', { name: 'Chat history' })).toHaveTextContent('Movable');
  });
});
