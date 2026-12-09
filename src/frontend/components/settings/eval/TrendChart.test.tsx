import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { EvalTrendsResponse } from './eval-types';
import { TrendChart } from './TrendChart';

const captured = vi.hoisted(() => ({
  chart: null as any,
  xAxis: null as any,
  yAxis: null as any,
  tooltip: null as any,
  legend: null as any,
  grid: null as any,
  lines: [] as any[],
}));

// Recharts' ResponsiveContainer measures 0x0 in jsdom and renders nothing, so
// capture the props each chart piece receives instead.
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="responsive">{children}</div>
  ),
  LineChart: (props: any) => {
    captured.chart = props;
    return <div data-testid="line-chart">{props.children}</div>;
  },
  Line: (props: any) => {
    captured.lines.push(props);
    return <div data-testid="line">{props.dataKey}</div>;
  },
  XAxis: (props: any) => {
    captured.xAxis = props;
    return null;
  },
  YAxis: (props: any) => {
    captured.yAxis = props;
    return null;
  },
  Tooltip: (props: any) => {
    captured.tooltip = props;
    return null;
  },
  Legend: (props: any) => {
    captured.legend = props;
    return null;
  },
  CartesianGrid: (props: any) => {
    captured.grid = props;
    return null;
  },
}));

const local = (d: number, h: number, m = 0) => new Date(2026, 0, d, h, m).toISOString();

describe('TrendChart', () => {
  beforeEach(() => {
    captured.lines = [];
    captured.chart = null;
    document.documentElement.classList.remove('dark');
  });
  afterEach(() => {
    document.documentElement.classList.remove('dark');
  });

  it('shows an empty-state message with fewer than 2 overall points', () => {
    const { rerender } = render(<TrendChart data={{ metrics: {}, overall: [] }} />);
    expect(screen.getByText('Need at least 2 eval runs to show trends.')).toBeInTheDocument();
    rerender(
      <TrendChart data={{ metrics: {}, overall: [{ completed_at: local(1, 9), eval_score: 0.5 }] }} />,
    );
    expect(screen.getByText('Need at least 2 eval runs to show trends.')).toBeInTheDocument();
    rerender(<TrendChart data={{ metrics: {} } as unknown as EvalTrendsResponse} />);
    expect(screen.getByText('Need at least 2 eval runs to show trends.')).toBeInTheDocument();
    expect(screen.queryByTestId('line-chart')).not.toBeInTheDocument();
  });

  it('merges overall and metric points into sorted chart rows', () => {
    const t1 = local(3, 9);
    const t2 = local(5, 10);
    const t3 = local(7, 11);
    const data: EvalTrendsResponse = {
      overall: [
        { completed_at: t3, eval_score: 0.9 },
        { completed_at: t1, eval_score: 0.5 },
      ],
      metrics: {
        'custom:tool_eval': [
          { completed_at: t1, pass_rate: 0.25 },
          { completed_at: t2, pass_rate: 0.333 },
          { completed_at: t3, pass_rate: null },
        ],
        'geval:other_metric': [{ completed_at: t2, pass_rate: 1 }],
      },
    };
    render(<TrendChart data={data} />);

    expect(captured.chart.data).toEqual([
      { ts: t1, Overall: 50, 'custom:tool_eval': 25 },
      { ts: t2, 'custom:tool_eval': 33, 'geval:other_metric': 100 },
      { ts: t3, Overall: 90 },
    ]);
    expect(screen.getAllByTestId('line').map((l) => l.textContent)).toEqual([
      'Overall',
      'custom:tool_eval',
      'geval:other_metric',
    ]);

    const [overall, metric] = captured.lines;
    expect(overall.strokeWidth).toBe(2.5);
    expect(overall.strokeDasharray).toBe('6 3');
    expect(overall.stroke).toBe('#dc2626');
    expect(metric.strokeWidth).toBe(2);
    expect(metric.strokeDasharray).toBeUndefined();
    expect(metric.stroke).toBe('#2563eb');
    expect(overall.dot.fill).toBe('#ffffff');
    expect(captured.grid.stroke).toBe('rgba(0,0,0,0.08)');
    expect(captured.xAxis.tick.fill).toBe('#71717a');
  });

  it('formats x-axis ticks as dates when points span several days', () => {
    const t1 = local(3, 9);
    const t2 = local(5, 10);
    render(
      <TrendChart
        data={{
          overall: [
            { completed_at: t1, eval_score: 0.1 },
            { completed_at: t2, eval_score: 0.2 },
          ],
          metrics: {},
        }}
      />,
    );
    expect(captured.xAxis.tickFormatter(t1)).toBe(
      new Date(t1).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }),
    );
  });

  it('formats x-axis ticks as times when all points share a day', () => {
    const t1 = local(4, 9, 15);
    const t2 = local(4, 14, 30);
    render(
      <TrendChart
        data={{
          overall: [
            { completed_at: t1, eval_score: 0.1 },
            { completed_at: t2, eval_score: 0.2 },
          ],
          metrics: {},
        }}
      />,
    );
    expect(captured.xAxis.tickFormatter(t2)).toBe(
      new Date(t2).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', hour12: true }),
    );
  });

  it('formats y-axis, tooltip and legend values', () => {
    const t1 = local(3, 9);
    render(
      <TrendChart
        data={{
          overall: [
            { completed_at: t1, eval_score: 0.1 },
            { completed_at: local(4, 9), eval_score: 0.2 },
          ],
          metrics: {},
        }}
      />,
    );
    expect(captured.yAxis.tickFormatter(42)).toBe('42%');
    expect(captured.yAxis.domain).toEqual([0, 100]);
    expect(captured.tooltip.labelFormatter(t1)).toBe(
      new Date(t1).toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }),
    );
    expect(captured.tooltip.formatter(75, 'custom:tool_eval')).toEqual(['75%', 'Actions Taken']);
    expect(captured.tooltip.formatter(10, 'Overall')).toEqual(['10%', 'Overall']);
    expect(captured.legend.formatter('custom:tool_eval')).toBe('Actions Taken');
  });

  it('uses the dark palette when the dark class is set and cycles colours', () => {
    document.documentElement.classList.add('dark');
    const t1 = local(3, 9);
    const t2 = local(4, 9);
    const metrics: EvalTrendsResponse['metrics'] = {};
    for (let i = 0; i < 5; i++) metrics[`m${i}`] = [{ completed_at: t1, pass_rate: 0.5 }];
    render(
      <TrendChart
        data={{
          overall: [
            { completed_at: t1, eval_score: 0.1 },
            { completed_at: t2, eval_score: 0.2 },
          ],
          metrics,
        }}
      />,
    );
    expect(captured.lines).toHaveLength(6);
    expect(captured.lines[0].stroke).toBe('#f56e6e');
    // sixth line wraps back to the first colour
    expect(captured.lines[5].stroke).toBe('#f56e6e');
    expect(captured.lines[0].dot.fill).toBe('#1e1e2e');
    expect(captured.grid.stroke).toBe('rgba(255,255,255,0.08)');
    expect(captured.xAxis.tick.fill).toBe('#a1a1aa');
  });
});
