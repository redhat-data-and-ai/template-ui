import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TodoListRenderer } from './TodoListRenderer';
import type { TodoItem } from './todo-utils';

const todos: TodoItem[] = [
  { content: 'Pending task', status: 'pending' },
  { content: 'Running task', status: 'in_progress' },
  { content: 'Done task', status: 'completed' },
  { content: 'Cancelled task', status: 'cancelled' },
];

function itemFor(text: string) {
  return screen.getByText(text).closest('li') as HTMLLIElement;
}

describe('TodoListRenderer', () => {
  it('renders nothing for an empty list', () => {
    const { container } = render(<TodoListRenderer todos={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows header with completed count and all items', () => {
    render(<TodoListRenderer todos={todos} />);
    expect(screen.getByText('Tasks')).toBeInTheDocument();
    expect(screen.getByText('1/4')).toBeInTheDocument();
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
  });

  it('styles each status distinctly when strikeAll is false', () => {
    render(<TodoListRenderer todos={todos} />);
    expect(screen.getByText('Pending task')).toHaveClass('text-neutral-300');
    expect(screen.getByText('Pending task')).not.toHaveClass('line-through');
    expect(screen.getByText('Running task')).toHaveClass('text-blue-100');
    expect(screen.getByText('Done task')).toHaveClass('line-through', 'text-neutral-500');
    expect(screen.getByText('Cancelled task')).toHaveClass('line-through', 'text-neutral-600');

    expect(itemFor('Pending task')).not.toHaveClass('opacity-60');
    expect(itemFor('Running task')).not.toHaveClass('opacity-60');
    expect(itemFor('Done task')).toHaveClass('opacity-60');
    expect(itemFor('Cancelled task')).toHaveClass('opacity-60');

    // every item shows a status icon (svg)
    for (const t of todos) {
      expect(itemFor(t.content).querySelector('svg')).not.toBeNull();
    }
    expect(itemFor('Running task').querySelector('svg')).toHaveClass('animate-spin');
  });

  it('strikes every item and hides icons for unfinished items when strikeAll is true', () => {
    render(<TodoListRenderer todos={todos} strikeAll />);
    for (const t of todos) {
      expect(screen.getByText(t.content)).toHaveClass('line-through', 'text-neutral-500');
      expect(itemFor(t.content)).toHaveClass('opacity-60');
    }
    expect(itemFor('Pending task').querySelector('svg')).toBeNull();
    expect(itemFor('Running task').querySelector('svg')).toBeNull();
    expect(itemFor('Done task').querySelector('svg')).not.toBeNull();
    expect(itemFor('Cancelled task').querySelector('svg')).not.toBeNull();
  });

  it('falls back to a default icon for an unknown status', () => {
    const odd = [{ content: 'Weird', status: 'mystery' } as unknown as TodoItem];
    render(<TodoListRenderer todos={odd} />);
    expect(itemFor('Weird').querySelector('svg')).not.toBeNull();
    expect(screen.getByText('0/1')).toBeInTheDocument();
  });
});
