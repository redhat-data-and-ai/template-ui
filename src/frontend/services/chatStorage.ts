import { ChatItem } from '../types/chat';
import { scopedStorageKey } from '../lib/app-paths';

function legacyChatsKey(): string | null {
  const parts = globalThis.window?.location?.pathname?.split('/').filter(Boolean) ?? [];
  if (parts.length < 2) return null;
  return `dataverse-ai-chats:${parts[0]}/${parts[1]}`;
}

function chatHasTranscript(chat: ChatItem): boolean {
  return (chat.messages ?? []).some((message) => {
    const calls = (message as { tool_calls?: Array<{ transcript?: unknown }> }).tool_calls;
    return Array.isArray(calls) && calls.some((call) => Array.isArray(call.transcript) && call.transcript.length > 0);
  });
}

function parseStoredChats(raw: string | null): ChatItem[] {
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return omitPrevProjectId(parsed)
    .filter((chat) => chat.id && chat.title)
    .map((chat) => ({
      ...chat,
      timestamp: new Date(chat.timestamp),
      messages: chat.messages || [],
      historicalActivities: chat.historicalActivities || {},
      feedback: chat.feedback ?? {},
    }));
}

function omitPrevProjectId(chats: ChatItem[]): ChatItem[] {
  return chats.map((chat) => {
    const copy = { ...chat } as ChatItem & { _prevProjectId?: unknown };
    delete copy._prevProjectId;
    return copy;
  });
}

class ChatStorageService {
  private readonly CHATS_STORAGE_KEY = scopedStorageKey('dataverse-ai-chats');
  private readonly MAX_CHATS = 50; // Limit to prevent localStorage bloat

  /**
   * Save chats to localStorage with error handling and size limits
   */
  saveChats(chats: ChatItem[]): boolean {
    try {
      const limitedChats = omitPrevProjectId(chats.slice(0, this.MAX_CHATS));
      localStorage.setItem(this.CHATS_STORAGE_KEY, JSON.stringify(limitedChats));
      return true;
    } catch (error) {
      console.error('Error saving chats to localStorage:', error);
      
      // If storage is full, try to reduce and save again
      try {
        const reducedChats = omitPrevProjectId(
          chats.slice(0, Math.floor(this.MAX_CHATS / 2)),
        );
        localStorage.setItem(this.CHATS_STORAGE_KEY, JSON.stringify(reducedChats));
        console.warn('localStorage was full, reduced chat history');
        return true;
      } catch (retryError) {
        console.error('Failed to save chats even after reducing history:', retryError);
        return false;
      }
    }
  }

  saveChatByThreadId(threadId: string, messages: any[]): boolean {
    
    const chats = this.loadChats();
    const threadIdChat = chats.find((chat) => chat.id === threadId);
    if (threadIdChat) {
      threadIdChat.messages = messages;
    } else {
      chats.push({
        id: threadId,
        messages: messages,
        title: messages[messages.length - 1]?.content,
        timestamp: new Date(),
        preview: messages[messages.length - 1]?.content,
        historicalActivities: {},
        feedback: {},
      });
    }
    return this.saveChats(chats);
  }

  /**
   * Load chats from localStorage with validation and error handling
   */
  loadChats(): ChatItem[] {
    try {
      const current = parseStoredChats(localStorage.getItem(this.CHATS_STORAGE_KEY));
      const legacyKey = legacyChatsKey();
      let legacy: ChatItem[] = [];
      if (legacyKey && legacyKey !== this.CHATS_STORAGE_KEY) {
        try {
          legacy = parseStoredChats(localStorage.getItem(legacyKey));
        } catch {
          legacy = [];
        }
      }
      if (legacy.length === 0) return current;
      const byId = new Map(current.map((chat) => [chat.id, chat]));
      for (const old of legacy) {
        const found = byId.get(old.id);
        if (!found) {
          byId.set(old.id, old);
          continue;
        }
        if (!chatHasTranscript(found) && chatHasTranscript(old)) {
          byId.set(old.id, { ...found, messages: old.messages });
        }
      }
      return [...byId.values()];
    } catch (error) {
      console.error('Error loading chats from localStorage:', error);
      this.clearChats(); // Clear corrupted data
      return [];
    }
  }



  /**
   * Clear all chat data
   */
  clearChats(): void {
    try {
      localStorage.removeItem(this.CHATS_STORAGE_KEY);
    } catch (error) {
      console.error('Error clearing chat storage:', error);
    }
  }

  /**
   * Get storage usage info for debugging
   */
  getStorageInfo(): { used: number; total: number; chatsCount: number } {
    try {
      const chats = this.loadChats();
      const chatsData = localStorage.getItem(this.CHATS_STORAGE_KEY) || '';
      
      return {
        used: chatsData.length,
        total: 5242880, // 5MB typical localStorage limit
        chatsCount: chats.length
      };
    } catch (error) {
      console.error('Error getting storage info:', error);
      return { used: 0, total: 5242880, chatsCount: 0 };
    }
  }
}

// Export singleton instance
export const chatStorage = new ChatStorageService();
