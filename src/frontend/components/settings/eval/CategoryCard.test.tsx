import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { CategoryCard } from './CategoryCard';

vi.mock('./SparklineChart', () => ({
  SparklineChart: ({ data }: { data: number[] }) => (
    <div data-testid="sparkline">{data.join(',')}</div>
  ),
}));

const base = { tag: 'tool_use', passCount: 3, failCount: 1, history: [] as number[] };

describe('CategoryCard', () => {
  it('renders title, counts and green score at 100%', () => {
    render(<CategoryCard {...base} latestScore={1} />);
    expect(screen.getByText('Tool Use')).toBeInTheDocument();
    expect(screen.getByText(/3 passed/)).toHaveTextContent('3 passed · 1 failed');
    expect(screen.getByText('100%')).toHaveClass('text-emerald-600');
    expect(screen.queryByText('No data')).not.toBeInTheDocument();
  });

  it('uses red for scores under 50% and yellow otherwise', () => {
    const { rerender } = render(<CategoryCard {...base} latestScore={0.3} />);
    expect(screen.getByText('30%')).toHaveClass('text-red-600');
    rerender(<CategoryCard {...base} latestScore={0.75} />);
    expect(screen.getByText('75%')).toHaveClass('text-yellow-600');
  });

  it('shows placeholder and "No data" when there is no score or history', () => {
    render(<CategoryCard {...base} latestScore={null} prevScore={0.5} />);
    expect(screen.getByText('--')).toHaveClass('text-muted-foreground');
    expect(screen.getByText('No data')).toBeInTheDocument();
    expect(screen.queryByText(/[↑↓]/)).not.toBeInTheDocument();
  });

  it('shows an upward delta', () => {
    render(<CategoryCard {...base} latestScore={0.8} prevScore={0.6} />);
    const delta = screen.getByText(/↑/);
    expect(delta).toHaveTextContent('↑ 20%');
    expect(delta).toHaveClass('text-emerald-600');
  });

  it('shows a downward delta', () => {
    render(<CategoryCard {...base} latestScore={0.4} prevScore={0.9} />);
    const delta = screen.getByText(/↓/);
    expect(delta).toHaveTextContent('↓ 50%');
    expect(delta).toHaveClass('text-red-600');
  });

  it('hides delta when unchanged', () => {
    render(<CategoryCard {...base} latestScore={0.5} prevScore={0.5} />);
    expect(screen.queryByText(/[↑↓]/)).not.toBeInTheDocument();
  });

  it('renders a sparkline when history has at least 2 points', () => {
    const { rerender } = render(<CategoryCard {...base} latestScore={null} history={[0.2, 0.4]} />);
    expect(screen.getByTestId('sparkline')).toHaveTextContent('0.2,0.4');
    expect(screen.queryByText('No data')).not.toBeInTheDocument();

    rerender(<CategoryCard {...base} latestScore={null} history={[0.2]} />);
    expect(screen.queryByTestId('sparkline')).not.toBeInTheDocument();
    expect(screen.getByText('No data')).toBeInTheDocument();
  });
});
