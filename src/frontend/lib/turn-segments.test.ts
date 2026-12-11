import { describe, it, expect } from 'vitest';
import type { Message } from '@langchain/langgraph-sdk';
import { answeredClarify, buildTurnSegments } from './turn-segments';

const ai = (extra: Record<string, unknown>, content = '') =>
  ({ type: 'ai', id: Math.random().toString(36), content, ...extra }) as unknown as Message;

describe('buildTurnSegments', () => {
  it('ignores non-AI messages and returns plain answers as stream segments', () => {
    const human = { type: 'human', id: 'h', content: 'hi' } as unknown as Message;
    expect(buildTurnSegments([human, ai({}, 'Hello')])).toEqual([{ type: 'stream', text: 'Hello' }]);
  });

  it('groups stored thinking and tool calls into one thought block before the answer', () => {
    const segments = buildTurnSegments([
      ai({ thinking: 'plan', tool_calls: [{ id: 't1', name: 'search', args: {} }] }),
      ai({}, 'Done'),
    ]);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toMatchObject({ type: 'thought' });
    expect((segments[0] as { items: unknown[] }).items).toHaveLength(2);
    expect(segments[1]).toEqual({ type: 'stream', text: 'Done' });
  });

  it('replaces an earlier tool call that shares an id with its later (completed) version', () => {
    const segments = buildTurnSegments([
      ai({ tool_calls: [{ id: 't1', name: 'search', args: {} }] }),
      ai({ tool_calls: [{ id: 't1', name: 'search', args: {}, content: 'result' }] }),
    ]);
    const tools = segments.flatMap((s) => (s.type === 'thought' ? s.items : []))
      .flatMap((i) => (i.kind === 'tools' ? i.tools : []));
    expect(tools).toHaveLength(1);
    expect(tools[0].content).toBe('result');
  });

  it('drops write_todos and unanswered clarify calls', () => {
    const segments = buildTurnSegments([
      ai({ tool_calls: [
        { id: 'a', name: 'write_todos', args: {} },
        { id: 'b', name: 'clarify', args: { question: 'Which?' } },
      ] }),
    ]);
    expect(segments).toEqual([]);
  });
});

describe('answeredClarify', () => {
  it('returns the question and answer only for an answered clarify call', () => {
    expect(answeredClarify({ name: 'clarify', args: { question: ' Q ' }, content: ' A ' }))
      .toEqual({ question: 'Q', answer: 'A' });
    expect(answeredClarify({ name: 'clarify', args: { question: 'Q' } })).toBeNull();
    expect(answeredClarify({ name: 'search', args: {}, content: 'x' })).toBeNull();
    expect(answeredClarify({ name: 'clarify', args: { question: 'Q' }, content: 'No preference. Continue with the most reasonable choice.' })).toBeNull();
  });
});
