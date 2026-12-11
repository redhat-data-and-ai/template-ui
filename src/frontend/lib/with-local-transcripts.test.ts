import { describe, expect, it } from 'vitest';
import type { Message } from '@langchain/langgraph-sdk';
import { withLocalTranscripts } from './with-local-transcripts';

describe('withLocalTranscripts', () => {
  it('keeps the on-screen stream and fills empty tool arguments', () => {
    const local = [{
      type: 'ai',
      id: 'm1',
      content: '',
      tool_calls: [{
        id: 'task-1',
        name: 'task',
        args: { subagent_type: 'initiative-scoring' },
        transcript: [{ id: 'note', content: 'still here' }],
      }],
    }] as Message[];
    const server = [{
      type: 'ai',
      id: 'm1',
      content: '',
      tool_calls: [{ id: 'task-1', name: 'task', args: {} }],
    }] as Message[];

    const [kept] = withLocalTranscripts(local, server) as Array<Message & {
      tool_calls: Array<{ args: { subagent_type?: string }; transcript?: Array<{ content: string }> }>;
    }>;

    expect(kept.tool_calls[0].transcript?.[0].content).toBe('still here');
    expect(kept.tool_calls[0].args.subagent_type).toBe('initiative-scoring');
  });

  it('does not replace arguments the server already has', () => {
    const local = [{
      type: 'ai', id: 'm1', content: '',
      tool_calls: [{ id: 'sql-1', name: 'execute_sql', args: { sql: 'select 1' } }],
    }] as Message[];
    const server = [{
      type: 'ai', id: 'm1', content: '',
      tool_calls: [{ id: 'sql-1', name: 'execute_sql', args: { sql: 'select 2' } }],
    }] as Message[];

    const [kept] = withLocalTranscripts(local, server) as Array<Message & {
      tool_calls: Array<{ args: { sql: string } }>;
    }>;

    expect(kept.tool_calls[0].args.sql).toBe('select 2');
  });
});
