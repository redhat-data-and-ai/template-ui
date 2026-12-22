interface ToolCallAppearanceInput {
  name: string;
  content?: unknown;
  status?: string;
}

export function isRunningToolCall(toolCall: { content?: unknown }): boolean {
  return toolCall.content == null;
}

export function toolCallAppearance(toolCall: ToolCallAppearanceInput) {
  const { name, status } = toolCall;
  const isMcpAuth = /^mcp__.+_auth$/.test(name);
  const failed = status === 'error' || (isMcpAuth && status === 'cancelled');
  let state: 'error' | 'running' | 'done' = 'done';
  if (failed) state = 'error';
  else if (isRunningToolCall(toolCall)) state = 'running';
  const authLabels = {
    running: 'MCP authentication',
    done: 'MCP connected',
    error: 'MCP authentication failed',
  };
  return { isMcpAuth, label: isMcpAuth ? authLabels[state] : name, state } as const;
}
