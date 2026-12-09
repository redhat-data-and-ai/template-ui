import React from 'react';
import { Provider } from 'react-redux';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { DeveloperSettings } from './DeveloperSettings';
import { createTestStore } from '../../test-utils/createTestStore';
import { setBranding } from '../../redux/slices/config';
import type { BrandingConfig } from '../../services/config.service';
import type { AgentStructure } from '../../services/agent-structure';

const fetchAgentStructure = vi.hoisted(() => vi.fn());
vi.mock('../../services/agent-structure', () => ({ fetchAgentStructure }));
vi.mock('./eval', () => ({ EvalDashboard: () => <div data-testid="eval-dashboard" /> }));

const STRUCTURE: AgentStructure = {
  name: 'demo',
  orchestrator: {
    name: 'orchestrator',
    description: 'Routes requests',
    model: 'claude-x',
    tools: ['search'],
    skills: ['summarise'],
    mcps: ['github'],
    subagents: ['researcher', 'missing'],
    body: 'You are the orchestrator.',
  },
  subagents: {
    researcher: { name: 'researcher' },
    writer: { name: 'writer', tools: ['write'] },
  },
  mcp_servers: { github: { display_name: 'GitHub' }, jira: {} },
  skills: { summarise: 'line one\nline two', empty: '' },
};

function renderSettings(version?: string) {
  const store = createTestStore();
  if (version) store.dispatch(setBranding({ version } as BrandingConfig));
  return render(
    <Provider store={store}>
      <DeveloperSettings />
    </Provider>,
  );
}

let writeText: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchAgentStructure.mockReset();
  writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
});

async function renderLoaded(structure: AgentStructure = STRUCTURE) {
  fetchAgentStructure.mockResolvedValue(structure);
  const utils = renderSettings('1.2.3');
  await screen.findByText('Agent structure');
  return utils;
}

describe('DeveloperSettings', () => {
  it('shows a loading indicator, the version and the eval section', async () => {
    let resolve: (s: AgentStructure) => void = () => {};
    fetchAgentStructure.mockReturnValue(new Promise((r) => { resolve = r; }));
    renderSettings('1.2.3');
    expect(screen.getByText('1.2.3')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading agent structure...');
    expect(screen.getByTestId('eval-dashboard')).toBeInTheDocument();
    await act(async () => { resolve(STRUCTURE); });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(fetchAgentStructure).toHaveBeenCalledTimes(1);
  });

  it('shows a dash when no version is configured', async () => {
    fetchAgentStructure.mockResolvedValue(STRUCTURE);
    renderSettings();
    expect(screen.getByText('—')).toBeInTheDocument();
    await screen.findByText('Agent structure');
  });

  it('shows an error when the structure cannot be loaded', async () => {
    fetchAgentStructure.mockRejectedValue(new Error('nope'));
    renderSettings();
    expect(await screen.findByText('Agent structure is unavailable.')).toBeInTheDocument();
  });

  it('collapses and expands sections', async () => {
    await renderLoaded();
    fireEvent.click(screen.getByRole('button', { name: 'Agent Evaluation' }));
    expect(screen.queryByTestId('eval-dashboard')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Agent Evaluation' }));
    expect(screen.getByTestId('eval-dashboard')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Agent Information' }));
    expect(screen.queryByText('Agent structure')).not.toBeInTheDocument();
  });

  it('renders the tree with only declared subagents, skills and MCP servers', async () => {
    await renderLoaded();
    const orchestratorNode = screen.getAllByRole('button', { name: /orchestrator/ })[0];
    expect(orchestratorNode).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByText('search').length).toBeGreaterThan(0);
    expect(screen.getByText('GitHub')).toBeInTheDocument();
    expect(screen.getByText('jira')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'summarise' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'empty' })).toBeInTheDocument();
    // researcher is declared and exists; "missing" is filtered out; writer is not declared.
    const treeButtons = screen.getAllByRole('button').filter((b) => b.className.includes('rounded px-1'));
    expect(treeButtons.map((b) => b.textContent)).toEqual(['orchestrator', 'researcher']);
    expect(treeButtons[1]).not.toHaveAttribute('aria-expanded');

    fireEvent.click(orchestratorNode);
    expect(orchestratorNode).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(orchestratorNode);
    expect(orchestratorNode).toHaveAttribute('aria-expanded', 'true');
    // Clicking a node without badges does nothing.
    fireEvent.click(treeButtons[1]);
    expect(treeButtons[1]).not.toHaveAttribute('aria-expanded');
  });

  it('falls back to all subagents and hides empty skill/MCP sections', async () => {
    await renderLoaded({
      name: 'x',
      orchestrator: { name: 'main' },
      subagents: { a: { name: 'a', skills: ['s'] }, b: { name: 'b', mcps: ['m'] } },
      mcp_servers: {},
      skills: undefined as unknown as Record<string, string>,
    });
    const treeButtons = screen.getAllByRole('button').filter((b) => b.className.includes('rounded px-1'));
    expect(treeButtons.map((b) => b.textContent)).toEqual(['main', 'a', 'b']);
    expect(screen.queryByText('Available skills')).not.toBeInTheDocument();
    expect(screen.queryByText('MCP servers')).not.toBeInTheDocument();
  });

  it('renders no subagent list when there are none', async () => {
    await renderLoaded({ name: 'x', orchestrator: { name: 'solo' }, subagents: {}, mcp_servers: {}, skills: {} });
    const treeButtons = screen.getAllByRole('button').filter((b) => b.className.includes('rounded px-1'));
    expect(treeButtons).toHaveLength(1);
  });

  describe('skill modal', () => {
    it('opens on click, shows content stats, copies and closes with focus restored', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await renderLoaded();
      const trigger = screen.getByRole('button', { name: 'summarise' });
      fireEvent.click(trigger);
      const dialog = screen.getByRole('dialog', { name: 'summarise' });
      expect(within(dialog).getByText(/2 lines · 17 characters/)).toBeInTheDocument();
      expect(within(dialog).getByText(/line one/)).toBeInTheDocument();
      expect(within(dialog).getByRole('button', { name: 'Close skill instructions' })).toHaveFocus();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Copy skill instructions' }));
      await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Skill instructions copied' })).toBeInTheDocument());
      expect(writeText).toHaveBeenCalledWith('line one\nline two');
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(within(dialog).getByRole('button', { name: 'Copy skill instructions' })).toBeInTheDocument();

      fireEvent.click(within(dialog).getByRole('button', { name: 'Close skill instructions' }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });

    it('opens via Enter/Space and shows the empty-content message', async () => {
      await renderLoaded();
      const trigger = screen.getByRole('button', { name: 'empty' });
      fireEvent.keyDown(trigger, { key: 'a' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      fireEvent.keyDown(trigger, { key: 'Enter' });
      expect(screen.getByRole('dialog')).toHaveTextContent('This skill does not include a SKILL.md instruction file.');
      expect(screen.getByText(/0 lines · 0 characters/)).toBeInTheDocument();
      fireEvent.keyDown(document, { key: 'x' });
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      fireEvent.keyDown(trigger, { key: ' ' });
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('closes on backdrop mousedown but not on mousedown inside the dialog', async () => {
      await renderLoaded();
      fireEvent.click(screen.getByRole('button', { name: 'summarise' }));
      const dialog = screen.getByRole('dialog');
      fireEvent.mouseDown(dialog);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      fireEvent.mouseDown(dialog.parentElement!);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('traps Tab focus within the dialog', async () => {
      await renderLoaded();
      fireEvent.click(screen.getByRole('button', { name: 'summarise' }));
      const dialog = screen.getByRole('dialog');
      const copy = within(dialog).getByRole('button', { name: 'Copy skill instructions' });
      const close = within(dialog).getByRole('button', { name: 'Close skill instructions' });

      fireEvent.keyDown(dialog, { key: 'Enter' });
      expect(close).toHaveFocus();
      fireEvent.keyDown(dialog, { key: 'Tab' });
      expect(copy).toHaveFocus();
      fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
      expect(close).toHaveFocus();
      // Tab in the middle of the list is left to the browser.
      copy.focus();
      fireEvent.keyDown(dialog, { key: 'Tab' });
      expect(copy).toHaveFocus();
      close.focus();
      fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
      expect(close).toHaveFocus();
    });

    it('focuses the dialog itself when nothing inside is focusable', async () => {
      await renderLoaded();
      fireEvent.click(screen.getByRole('button', { name: 'summarise' }));
      const dialog = screen.getByRole('dialog');
      const spy = vi.spyOn(dialog, 'querySelectorAll').mockReturnValue([] as unknown as NodeListOf<Element>);
      fireEvent.keyDown(dialog, { key: 'Tab' });
      expect(dialog).toHaveFocus();
      spy.mockRestore();
    });

    it('does nothing when the clipboard is unavailable or rejects', async () => {
      await renderLoaded();
      fireEvent.click(screen.getByRole('button', { name: 'summarise' }));
      writeText.mockRejectedValueOnce(new Error('denied'));
      fireEvent.click(screen.getByRole('button', { name: 'Copy skill instructions' }));
      await waitFor(() => expect(writeText).toHaveBeenCalled());
      expect(screen.getByRole('button', { name: 'Copy skill instructions' })).toBeInTheDocument();
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      fireEvent.click(screen.getByRole('button', { name: 'Copy skill instructions' }));
      expect(screen.getByRole('button', { name: 'Copy skill instructions' })).toBeInTheDocument();
    });
  });

  describe('agent details', () => {
    const agentsList = () => screen.getByText('Agents').parentElement!;

    it('expands the main agent to show all configuration and copies the system prompt', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      await renderLoaded();
      const list = agentsList();
      const main = within(list).getByRole('button', { name: /^orchestrator\s*Main agent$/ });
      expect(main).toHaveAttribute('aria-expanded', 'false');
      fireEvent.click(main);
      expect(main).toHaveAttribute('aria-expanded', 'true');
      expect(within(list).getByText('Routes requests')).toBeInTheDocument();
      expect(within(list).getByText('claude-x')).toBeInTheDocument();
      expect(within(list).getByText('Tools')).toBeInTheDocument();
      expect(within(list).getByText('Skills')).toBeInTheDocument();
      expect(within(list).getByText('MCP servers')).toBeInTheDocument();
      expect(within(list).getByText('You are the orchestrator.')).toBeInTheDocument();
      expect(within(list).queryByText('No additional configuration.')).not.toBeInTheDocument();

      fireEvent.click(within(list).getByRole('button', { name: 'Copy system prompt' }));
      await waitFor(() => expect(within(list).getByRole('button', { name: 'System prompt copied' })).toBeInTheDocument());
      expect(writeText).toHaveBeenCalledWith('You are the orchestrator.');
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(within(list).getByRole('button', { name: 'Copy system prompt' })).toBeInTheDocument();

      fireEvent.click(main);
      expect(within(list).queryByText('Routes requests')).not.toBeInTheDocument();
    });

    it('lists every subagent and shows a placeholder for agents without details', async () => {
      await renderLoaded();
      const list = agentsList();
      fireEvent.click(within(list).getByRole('button', { name: 'researcher' }));
      expect(within(list).getByText('No additional configuration.')).toBeInTheDocument();
      fireEvent.click(within(list).getByRole('button', { name: 'writer' }));
      expect(within(list).getByText('write')).toBeInTheDocument();
      expect(within(list).queryByText('System prompt')).not.toBeInTheDocument();
    });

    it('ignores clipboard failures when copying the system prompt', async () => {
      await renderLoaded();
      const list = agentsList();
      fireEvent.click(within(list).getByRole('button', { name: /^orchestrator\s*Main agent$/ }));
      writeText.mockRejectedValueOnce(new Error('denied'));
      fireEvent.click(within(list).getByRole('button', { name: 'Copy system prompt' }));
      await waitFor(() => expect(writeText).toHaveBeenCalled());
      expect(within(list).getByRole('button', { name: 'Copy system prompt' })).toBeInTheDocument();
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      fireEvent.click(within(list).getByRole('button', { name: 'Copy system prompt' }));
      expect(within(list).getByRole('button', { name: 'Copy system prompt' })).toBeInTheDocument();
    });
  });
});
