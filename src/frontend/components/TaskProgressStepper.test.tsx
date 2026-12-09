import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Message } from '@langchain/langgraph-sdk';
import { TaskProgressStepper } from './TaskProgressStepper';

const ai = (tool_calls: unknown): Message => ({ type: 'ai', content: '', tool_calls } as unknown as Message);
const tool = (tool_call_id: string | undefined): Message =>
  ({ type: 'tool', tool_call_id, content: 'done' } as unknown as Message);

describe('TaskProgressStepper', () => {
  it('renders nothing without steps', () => {
    const { container } = render(
      <TaskProgressStepper
        messages={[
          { type: 'human', content: 'hi' } as Message,
          ai(undefined),
          ai([]),
          ai([{ id: 'w', name: 'write_todos', args: {} }]),
        ]}
        isLoading
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders running and complete steps with connectors', () => {
    const { container } = render(
      <TaskProgressStepper
        messages={[
          ai([
            { id: 'a', name: 'search', args: {} },
            { id: 'b', name: 'task', args: { subagent_type: 'writer' } },
            { name: 'inline', args: {}, content: 'x' },
          ]),
          tool('a'),
          tool(undefined),
        ]}
        isLoading
      />,
    );
    expect(screen.getByText('search')).not.toHaveClass('capitalize');
    expect(screen.getByText('writer')).toHaveClass('capitalize');
    expect(screen.getByText('inline')).toBeInTheDocument();
    // one running step -> spinner present, no trailing "Processing"
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);
    expect(screen.queryByText('Processing')).not.toBeInTheDocument();
    // connectors between steps: running step uses border, complete uses green
    expect(container.querySelectorAll('.bg-border')).toHaveLength(1);
    expect(container.querySelectorAll('.bg-green-500\\/50')).toHaveLength(1);
  });

  it('shows Processing when loading and all steps are complete', () => {
    render(
      <TaskProgressStepper messages={[ai([{ id: 'a', name: 'search', args: {} }]), tool('a')]} isLoading />,
    );
    expect(screen.getByText('Processing')).toBeInTheDocument();
  });

  it('does not show Processing when not loading', () => {
    const { container } = render(
      <TaskProgressStepper messages={[ai([{ id: 'a', name: 'search', args: {} }]), tool('a')]} isLoading={false} />,
    );
    expect(screen.queryByText('Processing')).not.toBeInTheDocument();
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(0);
  });
});
