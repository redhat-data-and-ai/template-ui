import { describe, it, expect } from 'vitest';
import type { Message } from '@langchain/langgraph-sdk';
import chatsReducer, {
  addChat,
  appendMessageToChat,
  appendSubagentTranscript,
  attachSubagentTranscripts,
  clearAllChats,
  deleteChat,
  mergeSubagentToolResult,
  mergeToolResult,
  resolveAllPendingToolCalls,
  selectChatsByProject,
  setChats,
  setMessageFeedback,
  updateChat,
  updateLastMessageInChat,
  updateStreamingState,
  type ChatsState,
  type ChatItem,
} from './chats';
import { assignThreadToProjectThunk, deleteProjectThunk, unassignAllThreadsThunk } from './projects';

/** Minimal fixture shape that matches the runtime duck-type expected by chats slice reducers. */
type TestToolCall = {
  id: string;
  name: string;
  args: Record<string, unknown>;
  content?: string;
  transcript?: Array<{
    id: string;
    thinking?: string;
    content?: string;
    tool_calls?: Array<{ id?: string; name: string; args?: Record<string, unknown>; content?: unknown; status?: string }>;
  }>;
};
type TestMessage = {
  type: 'ai' | 'human';
  content: string;
  id: string;
  thinking?: string;
  tool_calls?: TestToolCall[];
};
/** Cast a TestMessage fixture to the LangGraph Message type used by the chats slice. */
function asMsg(m: TestMessage): Message {
  return m as unknown as Message;
}

// ── Factory helpers ───────────────────────────────────────────────────────────

function makeChat(id: string, overrides: Partial<ChatItem> = {}): ChatItem {
  return {
    id,
    title: `Chat ${id}`,
    timestamp: new Date().toISOString(),
    preview: '',
    messages: [],
    historicalActivities: {},
    feedback: {},
    ...overrides,
  };
}

function initialState(): ChatsState {
  return chatsReducer(undefined, { type: '@@INIT' });
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('chats slice — addChat', () => {
  it('adds a chat to the front of the list', () => {
    const chat = makeChat('c1');
    const s = chatsReducer(initialState(), addChat(chat));
    expect(s.chats[0].id).toBe('c1');
  });
});

describe('chats slice — updateChat', () => {
  it('updates fields on a matching chat', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, updateChat({ id: 'c1', updates: { title: 'New Title' } }));
    expect(s.chats[0].title).toBe('New Title');
  });

  it('is a no-op when the chat id is not found', () => {
    const base = chatsReducer(initialState(), addChat(makeChat('c1')));
    const s = chatsReducer(base, updateChat({ id: 'nonexistent', updates: { title: 'X' } }));
    expect(s.chats[0].title).toBe('Chat c1');
  });
});

describe('chats slice — deleteChat', () => {
  it('removes the chat from the list', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, deleteChat('c1'));
    expect(s.chats).toHaveLength(0);
  });
});

describe('chats slice — clearAllChats', () => {
  it('empties the chats list and clears streamingStates', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, clearAllChats());
    expect(s.chats).toHaveLength(0);
    expect(s.streamingStates).toEqual({});
  });
});

describe('chats slice — appendMessageToChat', () => {
  it('appends a message to the correct chat', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = { type: 'ai', content: 'Hello', tool_calls: [], id: 'msg-1' };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    expect(s.chats[0].messages).toHaveLength(1);
    expect((s.chats[0].messages[0] as TestMessage).id).toBe('msg-1');
  });

  it('is idempotent when the same message id is appended twice', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = { type: 'ai', content: 'Hello', tool_calls: [], id: 'msg-1' };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    expect(s.chats[0].messages).toHaveLength(1);
  });

  it('is a no-op when the chat does not exist', () => {
    const stub: TestMessage = { type: 'ai', content: '', id: 'x' };
    const s = chatsReducer(
      initialState(),
      appendMessageToChat({ chatId: 'missing', message: asMsg(stub) }),
    );
    expect(s.chats).toHaveLength(0);
  });

  it('attaches tool calls to the streamed sentence with the same id', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const sentence: TestMessage = {
      type: 'ai',
      content: 'This looks like a data query.',
      tool_calls: [],
      id: 'msg-1',
    };
    const card: TestMessage = {
      type: 'ai',
      content: '',
      id: 'msg-1',
      tool_calls: [{ id: 'tc-1', name: 'identify-dp', args: { subagent_type: 'identify-dp' } }],
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(sentence) }));
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(card) }));
    expect(s.chats[0].messages).toHaveLength(1);
    const stored = s.chats[0].messages[0] as TestMessage;
    expect(stored.content).toBe('This looks like a data query.');
    expect(stored.tool_calls).toEqual(card.tool_calls);
  });

  it('fills an empty task name and keeps the stream already on that call', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const transcript = [{ id: 'sub-1', content: 'Already shown' }];
    s = chatsReducer(s, appendMessageToChat({
      chatId: 'c1',
      message: asMsg({
        type: 'ai',
        content: '',
        id: 'msg-1',
        tool_calls: [{ id: 'task-1', name: 'task', args: {}, transcript }],
      }),
    }));
    s = chatsReducer(s, appendMessageToChat({
      chatId: 'c1',
      message: asMsg({
        type: 'ai',
        content: '',
        id: 'msg-1',
        tool_calls: [{ id: 'task-1', name: 'task', args: { subagent_type: 'initiative-scoring' } }],
      }),
    }));
    const stored = (s.chats[0].messages[0] as TestMessage).tool_calls![0] as {
      args?: Record<string, unknown>;
      transcript?: unknown;
    };
    expect(stored.args).toEqual({ subagent_type: 'initiative-scoring' });
    expect(stored.transcript).toEqual(transcript);
  });

  it('keeps a streamed thought separate from the answer', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const started: TestMessage = { type: 'ai', content: '', thinking: 'Let', id: 'msg-1', tool_calls: [] };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(started) }));
    s = chatsReducer(s, updateLastMessageInChat({ chatId: 'c1', content: ' me', part: 'thinking' }));
    s = chatsReducer(s, updateLastMessageInChat({ chatId: 'c1', content: 'The answer', part: 'text' }));
    const stored = s.chats[0].messages[0] as TestMessage;
    expect(stored.thinking).toBe('Let me');
    expect(stored.content).toBe('The answer');
  });

  it('replaces a thought when the update says to', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const started: TestMessage = { type: 'ai', content: '', thinking: 'hello', id: 'msg-1', tool_calls: [] };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(started) }));
    s = chatsReducer(s, updateLastMessageInChat({ chatId: 'c1', content: 'goodbye', part: 'thinking', replace: true }));
    const stored = s.chats[0].messages[0] as TestMessage;
    expect(stored.thinking).toBe('goodbye');
  });
});

describe('chats slice — updateLastMessageInChat', () => {
  it('concatenates new content onto the last message', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = { type: 'ai', content: 'Hello', tool_calls: [], id: 'm1' };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(s, updateLastMessageInChat({ chatId: 'c1', content: ' world' }));
    expect((s.chats[0].messages[0] as TestMessage).content).toBe('Hello world');
  });

  it('is a no-op when the chat has no messages', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, updateLastMessageInChat({ chatId: 'c1', content: 'x' }));
    expect(s.chats[0].messages).toHaveLength(0);
  });
});

describe('chats slice — mergeToolResult', () => {
  it('finds the matching tool_call_id and sets content', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = {
      type: 'ai',
      content: '',
      tool_calls: [{ id: 'tc-1', name: 'search', args: {} }],
      id: 'm1',
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(s, mergeToolResult({ chatId: 'c1', toolCallId: 'tc-1', content: 'result data' }));

    const toolCall = (s.chats[0].messages[0] as TestMessage).tool_calls![0];
    expect(toolCall.content).toBe('result data');
  });

  it('is a no-op when the tool_call_id is not found', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = {
      type: 'ai',
      content: '',
      tool_calls: [{ id: 'tc-1', name: 'search', args: {} }],
      id: 'm1',
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(s, mergeToolResult({ chatId: 'c1', toolCallId: 'missing', content: 'x' }));
    // tc-1 still has no content
    expect((s.chats[0].messages[0] as TestMessage).tool_calls![0].content).toBeUndefined();
  });

  it('merges mcpApp and fills arguments from the tool call args', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = {
      type: 'ai',
      content: '',
      tool_calls: [{ id: 'tc-1', name: 'show_chart', args: { topic: 'sales' } }],
      id: 'm1',
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(
      s,
      mergeToolResult({
        chatId: 'c1',
        toolCallId: 'tc-1',
        content: 'ok',
        artifact: { structured_content: { n: 1 } },
        mcpApp: {
          server: 'chart-mcp-server',
          resourceUri: 'ui://charts/app.html',
          result: { content: [{ type: 'text', text: 'ok' }], isError: false },
        },
      }),
    );

    const toolCall = (s.chats[0].messages[0] as TestMessage).tool_calls![0] as {
      content?: unknown;
      artifact?: { structured_content?: { n?: number } };
      mcpApp?: { arguments?: { topic?: string }; resourceUri?: string };
    };
    expect(toolCall.content).toBe('ok');
    expect(toolCall.artifact?.structured_content?.n).toBe(1);
    expect(toolCall.mcpApp?.resourceUri).toBe('ui://charts/app.html');
    expect(toolCall.mcpApp?.arguments?.topic).toBe('sales');
  });

  it('prefers mcpApp.arguments over tool call args when both are present', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = {
      type: 'ai',
      content: '',
      tool_calls: [{ id: 'tc-1', name: 'show_chart', args: { topic: 'sales' } }],
      id: 'm1',
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(
      s,
      mergeToolResult({
        chatId: 'c1',
        toolCallId: 'tc-1',
        content: 'ok',
        mcpApp: {
          server: 'chart-mcp-server',
          resourceUri: 'ui://charts/app.html',
          arguments: { topic: 'from-app' },
          result: { content: [], isError: false },
        },
      }),
    );

    const toolCall = (s.chats[0].messages[0] as TestMessage).tool_calls![0] as {
      mcpApp?: { arguments?: { topic?: string } };
    };
    expect(toolCall.mcpApp?.arguments?.topic).toBe('from-app');
  });
});

describe('chats slice — subagent transcript', () => {
  function withSubagentCard() {
    const s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const card: TestMessage = {
      type: 'ai',
      content: 'Asking the analyst.',
      id: 'orch-1',
      tool_calls: [{ id: 'call-parent', name: 'analyst', args: { subagent_type: 'analyst' } }],
    };
    return chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(card) }));
  }

  function parentTool(s: ChatsState): TestToolCall {
    return (s.chats[0].messages[0] as TestMessage).tool_calls![0];
  }

  it('adds a marked sentence to that card and leaves the orchestrator message alone', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'Hello', part: 'text',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: ' there', part: 'text',
    }));
    expect((s.chats[0].messages[0] as TestMessage).content).toBe('Asking the analyst.');
    expect(parentTool(s).transcript).toEqual([{ id: 'sub-1', content: 'Hello there' }]);
  });

  it('matches a saved transcript to the card with the same delegation', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const card: TestMessage = {
      type: 'ai',
      content: '',
      id: 'orch-1',
      tool_calls: [
        { id: 'call-b', name: 'analyst', args: { subagent_type: 'analyst', description: 'Second question' } },
        { id: 'call-a', name: 'analyst', args: { subagent_type: 'analyst', description: 'First question' } },
      ],
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(card) }));
    s = chatsReducer(s, attachSubagentTranscripts({
      chatId: 'c1',
      transcripts: [
        { delegation: 'First question', entries: [{ id: 'a', content: 'First answer' }] },
        { delegation: 'Second question', entries: [{ id: 'b', content: 'Second answer' }] },
      ],
    }));
    const tools = (s.chats[0].messages[0] as TestMessage).tool_calls!;
    expect(tools[0].transcript?.[0].content).toBe('Second answer');
    expect(tools[1].transcript?.[0].content).toBe('First answer');
  });

  it('keeps an on-screen thought when the saved entry has none', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, appendMessageToChat({
      chatId: 'c1',
      message: asMsg({
        type: 'ai',
        content: '',
        id: 'local-1',
        tool_calls: [{
          id: 'call-local',
          name: 'task',
          args: { subagent_type: 'publisher', description: 'Other work' },
          transcript: [{ id: 'sub-1', thinking: 'Let me look', content: 'Checking' }],
        }],
      }),
    }));
    s = chatsReducer(s, appendMessageToChat({
      chatId: 'c1',
      message: asMsg({
        type: 'ai',
        content: '',
        id: 'orch-1',
        tool_calls: [{
          id: 'call-server',
          name: 'task',
          args: { subagent_type: 'initiative-scoring', description: 'Score accounts' },
        }],
      }),
    }));
    s = chatsReducer(s, attachSubagentTranscripts({
      chatId: 'c1',
      transcripts: [{
        delegation: 'Score accounts',
        entries: [{ id: 'sub-1', content: 'Checking' }],
      }],
    }));
    const serverCard = (s.chats[0].messages[1] as TestMessage).tool_calls![0];
    expect(serverCard.transcript?.[0].thinking).toBe('Let me look');
  });

  it('keeps local text and adds a saved entry that is not on screen', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'Hello there', part: 'text',
    }));
    s = chatsReducer(s, attachSubagentTranscripts({
      chatId: 'c1',
      transcripts: [{
        delegation: '',
        entries: [
          { id: 'saved', content: 'Hi' },
          { id: 'sub-1', content: 'older copy' },
        ],
      }],
    }));
    expect(parentTool(s).transcript).toEqual([
      { id: 'saved', content: 'Hi' },
      { id: 'sub-1', content: 'Hello there' },
    ]);
  });

  it('replaces only the thought when a later thought arrives', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'Keep this', part: 'text',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1',
      toolCalls: [{ id: 'sql-1', name: 'execute_sql', args: { sql: 'select 1' } }],
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1',
      content: 'First thought', part: 'thinking',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1',
      content: 'Replaced thought', part: 'thinking', replace: true,
    }));
    const entry = parentTool(s).transcript?.[0];
    expect(entry?.thinking).toBe('Replaced thought');
    expect(entry?.content).toBe('Keep this');
    expect(entry?.tool_calls?.[0].args).toEqual({ sql: 'select 1' });
  });

  it('replaces card text when a joined stream sends the whole answer', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'Hel', part: 'text',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1',
      content: 'Hello', part: 'text', replace: true,
    }));
    expect(parentTool(s).transcript?.[0].content).toBe('Hello');
  });

  it('keeps the longer answer when a later chunk is only its prefix', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'Hello', part: 'text',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1',
      content: 'Hel', part: 'text', replace: true,
    }));
    expect(parentTool(s).transcript?.[0].content).toBe('Hello');
  });

  it('appends a live token that matches the start of the text already shown', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'Hello', part: 'text',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'Hello', part: 'thinking',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'H', part: 'text',
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1', content: 'H', part: 'thinking',
    }));
    expect(parentTool(s).transcript?.[0].content).toBe('HelloH');
    expect(parentTool(s).transcript?.[0].thinking).toBe('HelloH');
  });

  it('fills empty tool arguments when the same call arrives with its SQL', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1',
      toolCalls: [{ id: 'sql-1', name: 'execute_sql', args: {} }],
    }));
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1', toolCallId: 'call-parent', messageId: 'sub-1',
      toolCalls: [{ id: 'sql-1', name: 'execute_sql', args: { sql: 'select 1' } }],
    }));
    expect(parentTool(s).transcript?.[0].tool_calls?.[0].args).toEqual({ sql: 'select 1' });
  });

  it('fills the inner tool row and leaves the card result empty', () => {
    let s = withSubagentCard();
    s = chatsReducer(s, appendSubagentTranscript({
      chatId: 'c1',
      toolCallId: 'call-parent',
      messageId: 'sub-1',
      toolCalls: [{ id: 'inner-1', name: 'get_sql', args: {} }],
    }));
    s = chatsReducer(s, mergeSubagentToolResult({
      chatId: 'c1', parentToolCallId: 'call-parent', toolCallId: 'inner-1', content: 'rows',
    }));
    expect(parentTool(s).content).toBeUndefined();
    expect(parentTool(s).transcript?.[0].tool_calls?.[0].content).toBe('rows');
  });
});

describe('chats slice — resolveAllPendingToolCalls', () => {
  it('sets content to empty string on all tool_calls with null content', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = {
      type: 'ai',
      content: '',
      tool_calls: [
        { id: 'tc-1', name: 'a', args: {} },
        { id: 'tc-2', name: 'b', args: {} },
      ],
      id: 'm1',
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(s, resolveAllPendingToolCalls({ chatId: 'c1' }));

    const tcs = (s.chats[0].messages[0] as TestMessage).tool_calls!;
    expect(tcs[0].content).toBe('');
    expect(tcs[1].content).toBe('');
  });

  it('does not overwrite a tool_call that already has content', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = {
      type: 'ai',
      content: '',
      tool_calls: [{ id: 'tc-1', name: 'a', args: {}, content: 'already set' }],
      id: 'm1',
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(s, resolveAllPendingToolCalls({ chatId: 'c1' }));

    const tc = (s.chats[0].messages[0] as TestMessage).tool_calls![0];
    expect(tc.content).toBe('already set');
  });

  it('finishes a nested tool call that is still running', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const msg: TestMessage = {
      type: 'ai',
      content: '',
      id: 'm1',
      tool_calls: [{
        id: 'task-1',
        name: 'analyst',
        args: { subagent_type: 'analyst' },
        content: 'done',
        transcript: [{
          id: 'sub-1',
          tool_calls: [{ id: 'sql-1', name: 'execute_sql', args: {} }],
        }],
      }],
    };
    s = chatsReducer(s, appendMessageToChat({ chatId: 'c1', message: asMsg(msg) }));
    s = chatsReducer(s, resolveAllPendingToolCalls({ chatId: 'c1', status: 'cancelled', errorMessage: 'Stopped' }));
    const nested = (s.chats[0].messages[0] as TestMessage).tool_calls![0].transcript![0].tool_calls![0];
    expect(nested.content).toBe('Stopped');
    expect(nested.status).toBe('cancelled');
  });
});

describe('chats slice — setMessageFeedback', () => {
  it('stores up/down feedback for a message', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, setMessageFeedback({ chatId: 'c1', messageId: 'msg-1', feedback: 'up' }));
    expect(s.chats[0].feedback['msg-1']).toBe('up');
  });

  it('removes feedback when null is passed', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, setMessageFeedback({ chatId: 'c1', messageId: 'msg-1', feedback: 'down' }));
    s = chatsReducer(s, setMessageFeedback({ chatId: 'c1', messageId: 'msg-1', feedback: null }));
    expect(s.chats[0].feedback['msg-1']).toBeUndefined();
  });
});

describe('chats slice — updateStreamingState', () => {
  it('merges partial streaming state for a chat', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(
      s,
      updateStreamingState({ chatId: 'c1', state: { isLoading: true, error: null } }),
    );
    expect(s.streamingStates['c1'].isLoading).toBe(true);
  });

  it('stores a pendingInterrupt in streaming state', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    const interrupt = { value: 'Approve this action?', resumable: true };
    s = chatsReducer(
      s,
      updateStreamingState({ chatId: 'c1', state: { pendingInterrupt: interrupt } }),
    );
    expect(s.streamingStates['c1'].pendingInterrupt).toEqual(interrupt);
  });

  it('creates a new streaming state entry when none exists', () => {
    const s = chatsReducer(
      initialState(),
      updateStreamingState({ chatId: 'new-chat', state: { isLoading: true } }),
    );
    expect(s.streamingStates['new-chat'].isLoading).toBe(true);
    // defaults are preserved
    expect(s.streamingStates['new-chat'].pendingInterrupt).toBeNull();
  });
});

describe('chats slice — project assignment', () => {
  it('selectChatsByProject returns chats in that project', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    s = chatsReducer(s, addChat(makeChat('c2', { project_id: 'p1' })));
    const state = { chats: s };
    expect(selectChatsByProject(state, 'p1').map((c) => c.id)).toEqual(['c2']);
    expect(selectChatsByProject(state, 'p1')).toBe(selectChatsByProject(state, 'p1'));
  });

  it('optimistically sets project_id while assign is pending', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1', { project_id: null })));
    s = chatsReducer(
      s,
      assignThreadToProjectThunk.pending('', { threadId: 'c1', projectId: 'p1' }),
    );
    expect(s.chats[0].project_id).toBe('p1');
    expect(s.chats[0]._prevProjectId).toBeNull();
  });

  it('rolls back project_id when assign is rejected', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1', { project_id: 'p0' })));
    s = chatsReducer(
      s,
      assignThreadToProjectThunk.pending('', { threadId: 'c1', projectId: 'p1' }),
    );
    s = chatsReducer(
      s,
      assignThreadToProjectThunk.rejected(new Error('fail'), '', { threadId: 'c1', projectId: 'p1' }),
    );
    expect(s.chats[0].project_id).toBe('p0');
  });

  it('rolls back to null when the chat had no project_id field', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1')));
    expect(s.chats[0].project_id).toBeUndefined();
    s = chatsReducer(
      s,
      assignThreadToProjectThunk.pending('', { threadId: 'c1', projectId: 'p1' }),
    );
    s = chatsReducer(
      s,
      assignThreadToProjectThunk.rejected(new Error('fail'), '', { threadId: 'c1', projectId: 'p1' }),
    );
    expect(s.chats[0].project_id).toBeNull();
  });

  it('restores project_id on assign fulfilled after the chat list is replaced', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1', { project_id: null })));
    s = chatsReducer(
      s,
      assignThreadToProjectThunk.pending('', { threadId: 'c1', projectId: 'p1' }),
    );
    s = chatsReducer(
      s,
      setChats([{ ...s.chats[0], project_id: null, _prevProjectId: null }]),
    );
    s = chatsReducer(
      s,
      assignThreadToProjectThunk.fulfilled(
        { threadId: 'c1', projectId: 'p1' },
        '',
        { threadId: 'c1', projectId: 'p1' },
      ),
    );
    expect(s.chats[0].project_id).toBe('p1');
    expect(s.chats[0]._prevProjectId).toBeUndefined();
  });

  it('clears project_id for all project chats after unassign-all', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1', { project_id: 'p1' })));
    s = chatsReducer(s, addChat(makeChat('c2', { project_id: 'p1' })));
    s = chatsReducer(s, addChat(makeChat('c3', { project_id: 'p2' })));
    s = chatsReducer(
      s,
      unassignAllThreadsThunk.fulfilled(
        { projectId: 'p1' },
        '',
        'p1',
      ),
    );
    expect(s.chats.find((c) => c.id === 'c1')?.project_id).toBeNull();
    expect(s.chats.find((c) => c.id === 'c2')?.project_id).toBeNull();
    expect(s.chats.find((c) => c.id === 'c3')?.project_id).toBe('p2');
  });

  it('clears project_id when a project is deleted with keepThreads', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1', { project_id: 'p1' })));
    s = chatsReducer(
      s,
      deleteProjectThunk.fulfilled(
        { projectId: 'p1', deletedThreadIds: [], keepThreads: true },
        '',
        { projectId: 'p1', keepThreads: true },
      ),
    );
    expect(s.chats[0].project_id).toBeNull();
    expect(s.chats).toHaveLength(1);
  });

  it('leaves chats in place when a project is hard-deleted', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1', { project_id: 'p1' })));
    s = chatsReducer(
      s,
      deleteProjectThunk.fulfilled(
        { projectId: 'p1', deletedThreadIds: ['c1'], keepThreads: false },
        '',
        { projectId: 'p1', keepThreads: false },
      ),
    );
    expect(s.chats).toHaveLength(1);
    expect(s.chats[0].project_id).toBe('p1');
  });

  it('clears project_id when delete reports the project missing', () => {
    let s = chatsReducer(initialState(), addChat(makeChat('c1', { project_id: 'p1' })));
    s = chatsReducer(
      s,
      deleteProjectThunk.fulfilled(
        { projectId: 'p1', deletedThreadIds: [], keepThreads: false, missing: true },
        '',
        { projectId: 'p1', keepThreads: false },
      ),
    );
    expect(s.chats).toHaveLength(1);
    expect(s.chats[0].project_id).toBeNull();
  });
});


it('retains all pending interrupts and updates an existing interrupt by ID', () => {
  const a = {id:'a',value:'A',resumable:true};
  const b = {id:'b',value:'B',resumable:true};
  let state = chatsReducer(undefined, updateStreamingState({chatId:'multi',state:{pendingInterrupt:a}}));
  state = chatsReducer(state, updateStreamingState({chatId:'multi',state:{pendingInterrupt:b}}));
  state = chatsReducer(state, updateStreamingState({chatId:'multi',state:{pendingInterrupt:{...a,value:'Updated A'}}}));
  expect(state.streamingStates.multi.pendingInterrupts).toHaveLength(2);
  state = chatsReducer(state, updateStreamingState({chatId:'multi',state:{pendingInterrupts:[b]}}));
  expect(state.streamingStates.multi.pendingInterrupt).toEqual(b);
});
