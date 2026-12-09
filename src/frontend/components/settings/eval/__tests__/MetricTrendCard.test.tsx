import React from 'react';
import { render, screen } from '@testing-library/react';
import { MetricTrendCard } from '../MetricTrendCard';

vi.mock('../SparklineChart', () => ({
  SparklineChart: ({ data, color }: { data: number[]; color: string }) => (
    <div data-testid="sparkline" data-color={color}>{data.join(',')}</div>
  ),
}));

const pt = (completed_at: string, pass_rate: number | null) => ({ completed_at, pass_rate });

describe('MetricTrendCard', () => {
  it('shows the latest value, an upward delta and a sparkline of sorted points', () => {
    render(
      <MetricTrendCard
        metricKey="custom:my_metric"
        color="#123"
        points={[pt('2024-01-02T00:00:00Z', 0.8), pt('2024-01-01T00:00:00Z', 0.6)]}
      />,
    );
    expect(screen.getByText('My Metric')).toBeInTheDocument();
    const value = screen.getByText('80%');
    expect(value).toHaveClass('text-emerald-600');
    expect(screen.getByText(/20pts/)).toHaveClass('text-emerald-600');
    const spark = screen.getByTestId('sparkline');
    expect(spark).toHaveTextContent('0.6,0.8');
    expect(spark).toHaveAttribute('data-color', '#123');
  });

  it('shows a downward delta and red score below 50%', () => {
    render(
      <MetricTrendCard
        metricKey="x"
        color="red"
        points={[pt('2024-01-01T00:00:00Z', 0.9), pt('2024-01-02T00:00:00Z', 0.4)]}
      />,
    );
    expect(screen.getByText('40%')).toHaveClass('text-red-600');
    expect(screen.getByText(/50pts/)).toHaveClass('text-red-600');
  });

  it('uses amber between 50 and 70 and hides delta when unchanged', () => {
    render(
      <MetricTrendCard
        metricKey="x"
        color="red"
        points={[pt('2024-01-01T00:00:00Z', 0.6), pt('2024-01-02T00:00:00Z', 0.6)]}
      />,
    );
    expect(screen.getByText('60%')).toHaveClass('text-amber-600');
    expect(screen.queryByText(/pts/)).not.toBeInTheDocument();
  });

  it('renders a dash and no sparkline with a single point', () => {
    render(<MetricTrendCard metricKey="x" color="red" points={[pt('2024-01-01T00:00:00Z', null)]} />);
    expect(screen.getByText('—')).toHaveClass('text-muted-foreground');
    expect(screen.queryByTestId('sparkline')).not.toBeInTheDocument();
  });

  it('renders a dash with no points', () => {
    render(<MetricTrendCard metricKey="x" color="red" points={[]} latestOverallAt="2024-01-01T00:00:00Z" />);
    expect(screen.getByText('—')).toBeInTheDocument();
  });

  it('hides the current value when the metric was not part of the latest run', () => {
    render(
      <MetricTrendCard
        metricKey="x"
        color="red"
        latestOverallAt="2024-01-05T00:00:00Z"
        points={[pt('2024-01-01T00:00:00Z', 0.5), pt('2024-01-02T00:00:00Z', 0.9)]}
      />,
    );
    expect(screen.getByText('—')).toBeInTheDocument();
    expect(screen.queryByText(/pts/)).not.toBeInTheDocument();
    expect(screen.getByTestId('sparkline')).toBeInTheDocument();
  });

  it('shows the value when within 60s of the latest run', () => {
    render(
      <MetricTrendCard
        metricKey="x"
        color="red"
        latestOverallAt="2024-01-02T00:00:30Z"
        points={[pt('2024-01-02T00:00:00Z', 0.75)]}
      />,
    );
    expect(screen.getByText('75%')).toBeInTheDocument();
  });
});
