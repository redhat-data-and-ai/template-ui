import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { StreamEventRenderer } from './StreamEventRenderer';
import type { StreamEvent } from '../hooks/useDataStream';

const ts = '2024-01-01T00:00:00Z';
// The renderer handles more event types than the StreamEvent union declares.
const ev = (e: Record<string, unknown>) => ({ id: 'x', timestamp: ts, ...e }) as unknown as StreamEvent;

describe('StreamEventRenderer', () => {
  it('renders nothing with no events when not loading', () => {
    const { container } = render(<StreamEventRenderer events={[]} isLoading={false} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders only the processing indicator with no events while loading', () => {
    render(<StreamEventRenderer events={[]} isLoading />);
    expect(screen.getByText('Processing...')).toBeInTheDocument();
  });

  it('renders nothing when every event renders to null and not loading', () => {
    const { container } = render(
      <StreamEventRenderer events={[ev({ type: 'tool_call', tool_calls: [] }), ev({ type: 'tool_call' })]} isLoading={false} />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('groups consecutive tokens into one AI response, stringifying non-string content', () => {
    render(
      <StreamEventRenderer
        events={[
          ev({ type: 'token', content: 'Hello ' }),
          ev({ type: 'token', content: '**world**' }),
          ev({ type: 'start' }),
          ev({ type: 'token', content: { a: 1 } }),
        ]}
        isLoading={false}
      />,
    );
    const responses = screen.getAllByText('AI Response');
    expect(responses).toHaveLength(2);
    expect(screen.getByText('world').tagName).toBe('STRONG');
    expect(screen.getByText(/Hello/)).toBeInTheDocument();
    expect(screen.getByText('{"a":1}')).toBeInTheDocument();
    expect(screen.getByText('Session started')).toBeInTheDocument();
    expect(screen.queryByText('|')).not.toBeInTheDocument();
  });

  it('shows the cursor and spinner on a trailing token group while loading', () => {
    render(<StreamEventRenderer events={[ev({ type: 'token', content: 'partial' })]} isLoading />);
    expect(screen.getByText('partial')).toBeInTheDocument();
    expect(screen.getByText('|')).toBeInTheDocument();
    expect(screen.getByText('Processing...')).toBeInTheDocument();
  });

  it('renders thinking events as markdown with a spinner while loading', () => {
    const { container, rerender } = render(
      <StreamEventRenderer events={[ev({ type: 'thinking', content: 'pondering _deeply_' })]} isLoading />,
    );
    expect(screen.getByText('AI Thinking')).toBeInTheDocument();
    expect(screen.getByText('deeply').tagName).toBe('EM');
    expect(container.querySelectorAll('.animate-spin').length).toBe(2);
    rerender(<StreamEventRenderer events={[ev({ type: 'thinking', content: { x: 'y' } })]} isLoading={false} />);
    expect(screen.getByText('{"x":"y"}')).toBeInTheDocument();
    expect(container.querySelector('.animate-spin')).toBeNull();
  });

  it('renders a thinking event with no content', () => {
    render(<StreamEventRenderer events={[ev({ type: 'thinking' })]} isLoading={false} />);
    expect(screen.getByText('AI Thinking')).toBeInTheDocument();
  });

  it('expands and collapses each tool call independently', () => {
    render(
      <StreamEventRenderer
        events={[ev({
          type: 'tool_call',
          tool_calls: [
            { id: '1', name: 'search', args: { q: 'cats' } },
            { id: '2', name: 'calc', args: { n: 2 } },
          ],
        })]}
        isLoading={false}
      />,
    );
    expect(screen.queryByText('Arguments:')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /search/ }));
    expect(screen.getAllByText('Arguments:')).toHaveLength(1);
    expect(screen.getByText(/"q": "cats"/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /calc/ }));
    expect(screen.getAllByText('Arguments:')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: /search/ }));
    expect(screen.queryByText(/"q": "cats"/)).not.toBeInTheDocument();
    expect(screen.getByText(/"n": 2/)).toBeInTheDocument();
  });

  it('expands a tool result to show its content', () => {
    render(
      <StreamEventRenderer
        events={[ev({ type: 'tool_result', content: 'result text', tool_calls: [{ id: '1', name: 'search', args: {} }] })]}
        isLoading={false}
      />,
    );
    const btn = screen.getByRole('button', { name: /search result/ });
    expect(screen.queryByText('result text')).not.toBeInTheDocument();
    fireEvent.click(btn);
    expect(screen.getByText('Result:')).toBeInTheDocument();
    expect(screen.getByText('result text')).toBeInTheDocument();
    fireEvent.click(btn);
    expect(screen.queryByText('Result:')).not.toBeInTheDocument();
  });

  it('renders a tool result with no tool name or content', () => {
    render(<StreamEventRenderer events={[ev({ type: 'tool_result' })]} isLoading={false} />);
    fireEvent.click(screen.getByRole('button', { name: /result/ }));
    expect(screen.getByText('Result:')).toBeInTheDocument();
  });

  it('renders step_complete, complete, error and unknown events', () => {
    render(
      <StreamEventRenderer
        events={[
          ev({ type: 'step_complete', tool_calls: [{ id: '1', name: 'fetch', args: {} }] }),
          ev({ type: 'complete' }),
          ev({ type: 'error', content: 'Something broke' }),
          ev({ type: 'custom_thing', content: 'payload' }),
          ev({ type: 'empty_thing' }),
        ]}
        isLoading={false}
      />,
    );
    expect(screen.getByText(/Step fetch completed/)).toBeInTheDocument();
    expect(screen.getByText('Task completed')).toBeInTheDocument();
    expect(screen.getByText('Error')).toBeInTheDocument();
    expect(screen.getByText('Something broke')).toBeInTheDocument();
    expect(screen.getByText('custom_thing')).toBeInTheDocument();
    expect(screen.getByText('payload')).toBeInTheDocument();
    expect(screen.getByText('empty_thing')).toBeInTheDocument();
    expect(screen.getByText('No content')).toBeInTheDocument();
  });
});
