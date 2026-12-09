import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Message } from '@langchain/langgraph-sdk';
import { TasksSidebar } from './TasksSidebar';

const ai = (tool_calls: unknown): Message => ({ type: 'ai', content: '', tool_calls } as unknown as Message);
const tool = (tool_call_id: string | undefined, content: unknown): Message =>
  ({ type: 'tool', tool_call_id, content } as unknown as Message);

describe('TasksSidebar', () => {
  it('renders nothing when there are no entries and not loading', () => {
    const { container } = render(<TasksSidebar messages={[]} isLoading={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows a waiting message and no counter when loading without entries', () => {
    render(<TasksSidebar messages={[{ type: 'human', content: 'hi' } as Message]} isLoading />);
    expect(screen.getByText('Tasks & Tools')).toBeInTheDocument();
    expect(screen.getByText('Waiting for tasks...')).toBeInTheDocument();
    expect(screen.queryByText(/\d+\/\d+/)).not.toBeInTheDocument();
  });

  it('ignores non-array tool_calls and write_todos calls', () => {
    const { container } = render(
      <TasksSidebar
        messages={[ai(undefined), ai([{ id: 'w', name: 'write_todos', args: {} }])]}
        isLoading={false}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('lists running and completed tools with a progress counter', () => {
    render(
      <TasksSidebar
        messages={[
          ai([
            { id: 'a', name: 'search_docs', args: {} },
            { id: 'b', name: 'fetch_url', args: {} },
          ]),
          tool('a', 'plain result'),
          tool(undefined, 'orphan'),
        ]}
        isLoading
      />,
    );
    expect(screen.getByText('search_docs')).toHaveClass('font-mono');
    expect(screen.getByText('fetch_url')).toBeInTheDocument();
    expect(screen.getByText('plain result')).toBeInTheDocument();
    expect(screen.getByText('1/2')).toBeInTheDocument();
    expect(screen.queryByText('Waiting for tasks...')).not.toBeInTheDocument();
    // text results do not show a kind label
    expect(screen.queryByText('text')).not.toBeInTheDocument();
  });

  it('shows sub-agent names, truncated previews and artifact kinds', () => {
    const long = '# Heading ' + 'x'.repeat(100);
    render(
      <TasksSidebar
        messages={[
          ai([
            { id: 's', name: 'task', args: { subagent_type: 'researcher' } },
            { id: 'j', name: 'get_json', args: {} },
            { name: 'inline_tool', args: {}, content: 42 },
          ]),
          tool('s', long),
          tool('j', { ok: true }),
        ]}
        isLoading={false}
      />,
    );
    expect(screen.getByText('researcher')).toHaveClass('capitalize');
    expect(screen.getByText(long.substring(0, 80) + '...')).toBeInTheDocument();
    expect(screen.getByText('markdown')).toBeInTheDocument();
    // object content is JSON-stringified and detected as json
    expect(screen.getByText('{"ok":true}')).toBeInTheDocument();
    expect(screen.getByText('json')).toBeInTheDocument();
    // tool call with inline content (no id) counts as complete
    expect(screen.getByText('inline_tool')).toBeInTheDocument();
    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('3/3')).toBeInTheDocument();
  });
});
