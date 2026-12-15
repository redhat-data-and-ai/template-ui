import { describe, it, expect, beforeEach } from 'vitest';
import { chatStorage } from './chatStorage';

describe('chatStorage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('does not persist in-flight assign rollback state', () => {
    chatStorage.saveChats([
      {
        id: 'c1',
        title: 'Chat',
        preview: '',
        messages: [],
        project_id: 'p1',
        ...({ _prevProjectId: null } as { _prevProjectId: null }),
      },
    ]);

    const raw = JSON.parse(localStorage.getItem('dataverse-ai-chats') ?? '[]');
    expect(raw[0]._prevProjectId).toBeUndefined();
    expect(chatStorage.loadChats()[0]).not.toHaveProperty('_prevProjectId');
  });

  it('strips _prevProjectId from chats already in localStorage', () => {
    localStorage.setItem(
      'dataverse-ai-chats',
      JSON.stringify([
        {
          id: 'c1',
          title: 'Chat',
          preview: '',
          messages: [],
          project_id: 'p1',
          _prevProjectId: null,
        },
      ]),
    );
    expect(chatStorage.loadChats()[0]).not.toHaveProperty('_prevProjectId');
  });

  it('uses the older chat-address save when the current save has no subagent text', () => {
    window.history.pushState({}, '', '/chat/thread-1');
    const transcript = [{ id: 'sub-1', content: 'Already shown' }];
    localStorage.setItem(
      'dataverse-ai-chats:chat/thread-1',
      JSON.stringify([{
        id: 'thread-1',
        title: 'Chat',
        preview: '',
        messages: [{
          type: 'ai',
          tool_calls: [{ id: 'task', name: 'task', args: { subagent_type: 'researcher' }, transcript }],
        }],
      }]),
    );
    localStorage.setItem(
      'dataverse-ai-chats',
      JSON.stringify([{
        id: 'thread-1',
        title: 'Chat',
        preview: '',
        messages: [{ type: 'ai', tool_calls: [{ id: 'task', name: 'task', args: {} }] }],
      }]),
    );

    const loaded = chatStorage.loadChats().find((chat) => chat.id === 'thread-1');
    expect((loaded?.messages[0] as { tool_calls: Array<{ transcript?: unknown }> }).tool_calls[0].transcript).toEqual(transcript);
    window.history.pushState({}, '', '/');
  });
});
