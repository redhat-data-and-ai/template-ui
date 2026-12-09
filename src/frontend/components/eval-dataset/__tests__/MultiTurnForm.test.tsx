import React, { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MultiTurnForm } from '../MultiTurnForm';
import type { Turn } from '../eval-dataset-types';

const mkTurn = (id: string, over: Partial<Turn> = {}): Turn => ({
  id,
  userMessage: '',
  expectedResponse: '',
  expectedIntent: '',
  expectedKeywords: [''],
  toolCallEnabled: false,
  toolCallOrdered: false,
  expectedToolCalls: [],
  ...over,
});

const spies = { onNameChange: vi.fn(), onTurnsChange: vi.fn(), onDescriptionChange: vi.fn() };

function Harness({ initial = [mkTurn('a')] }: { initial?: Turn[] }) {
  const [name, setName] = useState('');
  const [turns, setTurns] = useState<Turn[]>(initial);
  const [description, setDescription] = useState('');
  return (
    <MultiTurnForm
      name={name}
      turns={turns}
      description={description}
      onNameChange={(v) => { spies.onNameChange(v); setName(v); }}
      onTurnsChange={(t) => { spies.onTurnsChange(t); setTurns(t); }}
      onDescriptionChange={(v) => { spies.onDescriptionChange(v); setDescription(v); }}
    />
  );
}

const lastTurns = (): Turn[] => spies.onTurnsChange.mock.calls.at(-1)![0];
const siblingButton = (el: HTMLElement) => el.parentElement!.querySelector('button');
const turnCard = (n: number) => screen.getByText(`Turn ${n}`).closest('div.rounded-lg') as HTMLElement;

beforeEach(() => {
  Object.values(spies).forEach((s) => s.mockReset());
  let i = 0;
  vi.spyOn(crypto, 'randomUUID').mockImplementation(() => `uuid-${++i}` as `${string}-${string}-${string}-${string}-${string}`);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('MultiTurnForm', () => {
  it('sanitises name and forwards description', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText(/Test Case Name/), { target: { value: 'Multi Turn#1' } });
    expect(spies.onNameChange).toHaveBeenCalledWith('multiturn1');
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'scenario' } });
    expect(spies.onDescriptionChange).toHaveBeenCalledWith('scenario');
    expect(screen.getByText('1 turn')).toBeInTheDocument();
  });

  it('adds, edits and removes turns', () => {
    render(<Harness />);
    expect(within(turnCard(1)).queryByTitle('Remove turn')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add another turn/ }));
    expect(lastTurns()).toHaveLength(2);
    expect(lastTurns()[1].id).toBe('uuid-1');
    expect(screen.getByText('2 turns')).toBeInTheDocument();

    const card2 = turnCard(2);
    fireEvent.change(within(card2).getByLabelText(/User says/), { target: { value: 'u2' } });
    fireEvent.change(within(card2).getByLabelText(/Agent should respond/), { target: { value: 'r2' } });
    fireEvent.change(within(card2).getByLabelText('User intent'), { target: { value: 'i2' } });
    expect(lastTurns()[1]).toMatchObject({ userMessage: 'u2', expectedResponse: 'r2', expectedIntent: 'i2' });
    expect(lastTurns()[0].userMessage).toBe('');

    fireEvent.click(within(turnCard(2)).getByTitle('Remove turn'));
    expect(lastTurns().map((t) => t.id)).toEqual(['a']);
    expect(screen.queryByText('Turn 2')).not.toBeInTheDocument();
  });

  it('edits keyword rows for a turn', () => {
    render(<Harness />);
    const toggle = screen.getByRole('button', { name: /Expected keywords/ });
    fireEvent.click(toggle);
    const inputs = () => screen.getAllByPlaceholderText(/Normal, 22.9/);
    expect(siblingButton(inputs()[0])).toBeNull();
    fireEvent.change(inputs()[0], { target: { value: 'k1' } });
    expect(lastTurns()[0].expectedKeywords).toEqual(['k1']);
    expect(screen.getByText('1 row')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add row/ }));
    fireEvent.change(inputs()[1], { target: { value: 'k2' } });
    expect(screen.getByText('2 rows')).toBeInTheDocument();
    fireEvent.click(siblingButton(inputs()[0])!);
    expect(lastTurns()[0].expectedKeywords).toEqual(['k2']);
    fireEvent.click(toggle);
    expect(screen.queryByPlaceholderText(/Normal, 22.9/)).not.toBeInTheDocument();
  });

  it('falls back to default keyword row when keywords are missing', () => {
    const t = { id: 'n' } as unknown as Turn;
    render(<Harness initial={[t]} />);
    fireEvent.click(screen.getByRole('button', { name: /Expected keywords/ }));
    expect(screen.getAllByPlaceholderText(/Normal, 22.9/)).toHaveLength(1);
    expect(screen.getByLabelText(/User says/)).toHaveValue('');
  });

  it('toggles tool calls and edits tools and args', () => {
    render(<Harness />);
    const toggle = screen.getByLabelText('This turn expects a tool call');
    fireEvent.click(toggle);
    expect(lastTurns()[0]).toMatchObject({
      toolCallEnabled: true,
      expectedToolCalls: [{ toolName: '', arguments: [{ key: '', value: '' }] }],
    });
    expect(screen.getByText('1 tool call expected')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/Must be called in exact order/));
    expect(lastTurns()[0].toolCallOrdered).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('tool_name'), { target: { value: 'search' } });
    fireEvent.change(screen.getByPlaceholderText('key'), { target: { value: 'q' } });
    fireEvent.change(screen.getByPlaceholderText('value'), { target: { value: 'x' } });
    expect(lastTurns()[0].expectedToolCalls[0]).toEqual({ toolName: 'search', arguments: [{ key: 'q', value: 'x' }] });
    expect(siblingButton(screen.getByPlaceholderText('key'))).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /arg$/ }));
    fireEvent.change(screen.getAllByPlaceholderText('key')[1], { target: { value: 'n' } });
    expect(lastTurns()[0].expectedToolCalls[0].arguments).toEqual([{ key: 'q', value: 'x' }, { key: 'n', value: '' }]);
    fireEvent.click(siblingButton(screen.getAllByPlaceholderText('key')[0])!);
    expect(lastTurns()[0].expectedToolCalls[0].arguments).toEqual([{ key: 'n', value: '' }]);

    fireEvent.click(screen.getByRole('button', { name: /Add tool call/ }));
    expect(screen.getAllByPlaceholderText('tool_name')).toHaveLength(2);
    expect(screen.getByText('2 tool calls expected')).toBeInTheDocument();
    fireEvent.change(screen.getAllByPlaceholderText('tool_name')[1], { target: { value: 'second' } });
    expect(lastTurns()[0].expectedToolCalls.map((c) => c.toolName)).toEqual(['search', 'second']);
    const removeFirstTool = screen.getAllByText('Tool name')[0].parentElement!.querySelector('button')!;
    fireEvent.click(removeFirstTool);
    expect(lastTurns()[0].expectedToolCalls.map((c) => c.toolName)).toEqual(['second']);

    fireEvent.click(toggle);
    expect(lastTurns()[0]).toMatchObject({ toolCallEnabled: false });
    expect(lastTurns()[0].expectedToolCalls).toHaveLength(1);
    expect(screen.queryByPlaceholderText('tool_name')).not.toBeInTheDocument();
    expect(screen.queryByText(/tool call.* expected/)).not.toBeInTheDocument();
  });

  it('counts at least one tool call for an enabled turn with none defined', () => {
    render(<Harness initial={[mkTurn('a', { toolCallEnabled: true }), mkTurn('b', { toolCallEnabled: true, expectedToolCalls: [{ toolName: 'x', arguments: [] }] })]} />);
    expect(screen.getByText('2 tool calls expected')).toBeInTheDocument();
  });

  it('keeps existing tool calls when re-enabling', () => {
    const existing = [{ toolName: 'keep', arguments: [{ key: 'a', value: 'b' }] }];
    render(<Harness initial={[mkTurn('a', { expectedToolCalls: existing })]} />);
    fireEvent.click(screen.getByLabelText('This turn expects a tool call'));
    expect(lastTurns()[0].expectedToolCalls).toEqual(existing);
  });
});
