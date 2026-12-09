import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ActivityTimeline, type ProcessedEvent } from './ActivityTimeline';

describe('ActivityTimeline', () => {
  it('shows a searching indicator while loading with no events', () => {
    render(<ActivityTimeline processedEvents={[]} isLoading />);
    expect(screen.getByText('Research')).toBeInTheDocument();
    expect(screen.getByText('Searching...')).toBeInTheDocument();
    expect(screen.queryByText('No activity to display.')).not.toBeInTheDocument();
  });

  it('shows empty state when not loading and no events', () => {
    render(<ActivityTimeline processedEvents={[]} isLoading={false} />);
    expect(screen.getByText('No activity to display.')).toBeInTheDocument();
    expect(screen.getByText('Timeline will update during processing.')).toBeInTheDocument();
    expect(screen.queryByText('Searching...')).not.toBeInTheDocument();
  });

  it('renders each event with string, array and object data while loading', () => {
    const events: ProcessedEvent[] = [
      { title: 'Generating queries', data: 'query one' },
      { title: 'Thinking hard', data: ['a', 'b'] },
      { title: 'Reflection step', data: { ok: true } },
      { title: 'Web Research', data: 'sources' },
      { title: 'Finalizing answer', data: 'done' },
      { title: 'Other step', data: 1 },
    ];
    const { container } = render(<ActivityTimeline processedEvents={events} isLoading />);
    for (const e of events) {
      expect(screen.getByText(e.title)).toBeInTheDocument();
    }
    expect(screen.getByText('query one')).toBeInTheDocument();
    expect(screen.getByText('a, b')).toBeInTheDocument();
    expect(screen.getByText('{"ok":true}')).toBeInTheDocument();
    expect(screen.getByText('1')).toBeInTheDocument();
    // trailing "Searching..." while still loading
    expect(screen.getByText('Searching...')).toBeInTheDocument();
    // connector line drawn for every event, including the last while loading
    expect(container.querySelectorAll('.bg-neutral-600.w-0\\.5')).toHaveLength(events.length);
    // "thinking" event icon spins
    const thinking = screen.getByText('Thinking hard').closest('.relative') as HTMLElement;
    expect(thinking.querySelector('svg')).toHaveClass('animate-spin');
    const other = screen.getByText('Other step').closest('.relative') as HTMLElement;
    expect(other.querySelector('svg')).not.toHaveClass('animate-spin');
  });

  it('auto-collapses when loading finishes with events and toggles on header click', async () => {
    const user = userEvent.setup();
    const events: ProcessedEvent[] = [
      { title: 'Step A', data: 'x' },
      { title: 'Step B', data: 'y' },
    ];
    const { rerender, container } = render(<ActivityTimeline processedEvents={events} isLoading />);
    expect(screen.getByText('Step A')).toBeInTheDocument();

    rerender(<ActivityTimeline processedEvents={events} isLoading={false} />);
    expect(screen.queryByText('Step A')).not.toBeInTheDocument();

    await user.click(screen.getByText('Research'));
    expect(screen.getByText('Step A')).toBeInTheDocument();
    expect(screen.queryByText('Searching...')).not.toBeInTheDocument();
    // last event has no connector line when not loading
    expect(container.querySelectorAll('.bg-neutral-600.w-0\\.5')).toHaveLength(1);

    await user.click(screen.getByText('Research'));
    expect(screen.queryByText('Step A')).not.toBeInTheDocument();
  });
});
