import { render, screen } from '@testing-library/react';
import type { Message } from '@langchain/langgraph-sdk';
import { describe, expect, it } from 'vitest';
import { TaskProgressStepper } from './TaskProgressStepper';

const authName = 'mcp__jira_mcp_auth';

function authCall(status?: string, content?: string): Message {
  return {
    type: 'ai',
    content: '',
    tool_calls: [{ id: 'auth-call', name: authName, args: {}, status, content }],
  };
}

describe('TaskProgressStepper MCP authentication', () => {
  it.each([
    [undefined, undefined, 'MCP authentication', 'blue', 'loader-circle'],
    ['success', 'Connected', 'MCP connected', 'green', 'circle-check-big'],
    ['error', 'Connection failed', 'MCP authentication failed', 'red', 'circle-alert'],
    ['cancelled', '', 'MCP authentication failed', 'red', 'circle-alert'],
  ])('renders %s auth calls with a friendly label and matching status', (status, content, label, color, icon) => {
    const { container } = render(<TaskProgressStepper messages={[authCall(status, content)]} isLoading={false} />);

    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByText(authName)).not.toBeInTheDocument();
    expect(container.querySelector(`.pf-m-${color} svg.lucide-${icon}`)).toBeInTheDocument();
  });

  it('uses the error status from a separate tool result', () => {
    const messages: Message[] = [
      authCall(),
      { type: 'tool', tool_call_id: 'auth-call', content: 'Connection failed', status: 'error' },
    ];
    const { container } = render(<TaskProgressStepper messages={messages} isLoading={false} />);

    expect(screen.getByText('MCP authentication failed')).toBeInTheDocument();
    expect(container.querySelector('.pf-m-red svg.lucide-circle-alert')).toBeInTheDocument();
    expect(container.querySelector('.pf-m-green')).not.toBeInTheDocument();
  });
});
