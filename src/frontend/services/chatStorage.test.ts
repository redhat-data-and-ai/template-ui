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

  it('persists a new chat even when 50 chats are already stored', () => {
    const existing = Array.from({ length: 50 }, (_, n) => ({
      id: `c${n}`, title: `Chat ${n}`, preview: '', messages: [],
    }));
    chatStorage.saveChats(existing);

    chatStorage.saveChatByThreadId('brand-new', [{ type: 'human', content: 'hi', id: 'm1' }]);

    const ids = chatStorage.loadChats().map((c) => c.id);
    expect(ids[0]).toBe('brand-new');
    expect(ids).toHaveLength(50);
  });
});
