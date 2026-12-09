import React, { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { SingleTurnForm } from '../SingleTurnForm';
import type { CaseTag, Turn } from '../eval-dataset-types';

const baseTurn = (over: Partial<Turn> = {}): Turn => ({
  id: 't1',
  userMessage: '',
  expectedResponse: '',
  expectedIntent: '',
  expectedKeywords: [''],
  toolCallEnabled: false,
  toolCallOrdered: false,
  expectedToolCalls: [],
  ...over,
});

const spies = {
  onNameChange: vi.fn(),
  onTagChange: vi.fn(),
  onTurnChange: vi.fn(),
  onDescriptionChange: vi.fn(),
};

function Harness({ initialTurn = baseTurn(), initialTag = 'non_hitl' as CaseTag }) {
  const [name, setName] = useState('');
  const [tag, setTag] = useState<CaseTag>(initialTag);
  const [turn, setTurn] = useState<Turn>(initialTurn);
  const [description, setDescription] = useState('');
  return (
    <SingleTurnForm
      name={name}
      tag={tag}
      turn={turn}
      description={description}
      onNameChange={(v) => { spies.onNameChange(v); setName(v); }}
      onTagChange={(v) => { spies.onTagChange(v); setTag(v); }}
      onTurnChange={(t) => { spies.onTurnChange(t); setTurn(t); }}
      onDescriptionChange={(v) => { spies.onDescriptionChange(v); setDescription(v); }}
    />
  );
}

const lastTurn = (): Turn => spies.onTurnChange.mock.calls.at(-1)![0];
const siblingButton = (el: HTMLElement) => el.parentElement!.querySelector('button')!;

beforeEach(() => {
  Object.values(spies).forEach((s) => s.mockReset());
});

describe('SingleTurnForm', () => {
  it('sanitises the name and forwards description', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText(/Test Case Name/), { target: { value: 'My Case_1!' } });
    expect(spies.onNameChange).toHaveBeenCalledWith('mycase1');
    expect(screen.getByLabelText(/Test Case Name/)).toHaveValue('mycase1');
    fireEvent.change(screen.getByLabelText(/Description/), { target: { value: 'desc' } });
    expect(spies.onDescriptionChange).toHaveBeenCalledWith('desc');
  });

  it('switches tag and hides optional fields for HITL', () => {
    render(<Harness />);
    expect(screen.getByLabelText('What is the user trying to accomplish?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /HITL approval/ }));
    expect(spies.onTagChange).toHaveBeenCalledWith('hitl');
    expect(screen.getByRole('button', { name: /HITL approval/ })).toHaveClass('border-primary');
    expect(screen.queryByLabelText('What is the user trying to accomplish?')).not.toBeInTheDocument();
    expect(screen.queryByText('Expected keywords')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Non-HITL/ }));
    expect(spies.onTagChange).toHaveBeenLastCalledWith('non_hitl');
  });

  it('updates user message, expected response and intent', () => {
    render(<Harness />);
    fireEvent.change(screen.getByLabelText(/What does the user ask/), { target: { value: 'hi' } });
    expect(lastTurn().userMessage).toBe('hi');
    fireEvent.change(screen.getByLabelText(/What should the agent respond/), { target: { value: 'hello' } });
    expect(lastTurn()).toMatchObject({ userMessage: 'hi', expectedResponse: 'hello' });
    fireEvent.change(screen.getByLabelText('What is the user trying to accomplish?'), { target: { value: 'greet' } });
    expect(lastTurn().expectedIntent).toBe('greet');
  });

  it('normalises a turn with missing fields', () => {
    const partial = { id: 'x' } as unknown as Turn;
    render(<Harness initialTurn={partial} />);
    expect(screen.getByLabelText(/What does the user ask/)).toHaveValue('');
    expect(screen.getByText('OFF')).toBeInTheDocument();
  });

  it('expands keywords and edits, adds and removes rows with a count badge', () => {
    render(<Harness />);
    const toggle = screen.getByRole('button', { name: /Expected keywords/ });
    fireEvent.click(toggle);
    const inputs = () => screen.getAllByPlaceholderText(/OR within row/);
    expect(inputs()).toHaveLength(1);
    expect(siblingButton(inputs()[0])).toBeNull();
    fireEvent.change(inputs()[0], { target: { value: 'a, b' } });
    expect(lastTurn().expectedKeywords).toEqual(['a, b']);
    expect(screen.getByText('1 row')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Add AND row/ }));
    fireEvent.change(inputs()[1], { target: { value: 'c' } });
    expect(screen.getByText('2 rows')).toBeInTheDocument();
    fireEvent.click(siblingButton(inputs()[0]));
    expect(lastTurn().expectedKeywords).toEqual(['c']);
    fireEvent.click(toggle);
    expect(screen.queryByPlaceholderText(/OR within row/)).not.toBeInTheDocument();
  });

  it('enables tool calls and edits tools and arguments', () => {
    render(<Harness />);
    const toggle = screen.getByRole('checkbox');
    fireEvent.click(toggle);
    expect(lastTurn()).toMatchObject({
      toolCallEnabled: true,
      expectedToolCalls: [{ toolName: '', arguments: [{ key: '', value: '' }] }],
    });
    expect(screen.getByText('ON')).toBeInTheDocument();
    expect(screen.getByText('Tool 1')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/Tool calls must be in exact order/));
    expect(lastTurn().toolCallOrdered).toBe(true);

    fireEvent.change(screen.getByPlaceholderText('tool_name'), { target: { value: 'calc' } });
    fireEvent.change(screen.getByPlaceholderText('key'), { target: { value: 'x' } });
    fireEvent.change(screen.getByPlaceholderText('value'), { target: { value: '1' } });
    expect(lastTurn().expectedToolCalls[0]).toEqual({ toolName: 'calc', arguments: [{ key: 'x', value: '1' }] });

    fireEvent.click(screen.getByRole('button', { name: /Add argument/ }));
    expect(screen.getAllByPlaceholderText('key')).toHaveLength(2);
    fireEvent.change(screen.getAllByPlaceholderText('key')[1], { target: { value: 'y' } });
    expect(lastTurn().expectedToolCalls[0].arguments).toEqual([{ key: 'x', value: '1' }, { key: 'y', value: '' }]);
    fireEvent.click(siblingButton(screen.getAllByPlaceholderText('key')[0]));
    expect(lastTurn().expectedToolCalls[0].arguments).toEqual([{ key: 'y', value: '' }]);

    fireEvent.click(screen.getByRole('button', { name: /Add tool call/ }));
    expect(screen.getByText('Tool 2')).toBeInTheDocument();
    fireEvent.change(screen.getAllByPlaceholderText('tool_name')[1], { target: { value: 'second' } });
    const removeTool = screen.getByText('Tool 1').parentElement!.querySelector('button')!;
    fireEvent.click(removeTool);
    expect(lastTurn().expectedToolCalls.map((t) => t.toolName)).toEqual(['second']);
    expect(screen.queryByText('Tool 2')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(lastTurn()).toMatchObject({ toolCallEnabled: false });
    expect(lastTurn().expectedToolCalls).toHaveLength(1);
    expect(screen.queryByText('Tool 1')).not.toBeInTheDocument();
  });

  it('keeps existing tool calls when re-enabling', () => {
    const existing = [{ toolName: 'keep', arguments: [{ key: 'a', value: 'b' }] }];
    render(<Harness initialTurn={baseTurn({ expectedToolCalls: existing })} />);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(lastTurn().expectedToolCalls).toEqual(existing);
    expect(screen.getByPlaceholderText('tool_name')).toHaveValue('keep');
  });
});
