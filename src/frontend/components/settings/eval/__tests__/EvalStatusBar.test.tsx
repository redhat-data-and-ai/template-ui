import React from 'react';
import { act, render, screen } from '@testing-library/react';
import { EvalStatusBar } from '../EvalStatusBar';

const base = { score: null, pass: 0, fail: 0 };

describe('EvalStatusBar', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([null, 'unknown', 'something_else'])('renders nothing for status %s', (status) => {
    const { container } = render(<EvalStatusBar {...base} status={status} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows running state with a ticking elapsed timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2024-01-01T00:00:00Z'));
    const triggeredAt = Date.now() - 5_000;
    const { unmount } = render(<EvalStatusBar {...base} status="in_progress" triggeredAt={triggeredAt} />);
    expect(screen.getByText('Evaluating…')).toBeInTheDocument();
    expect(screen.getByText('5s')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByText('1m 5s')).toBeInTheDocument();
    unmount();
  });

  it('shows running state without elapsed time when not triggered', () => {
    render(<EvalStatusBar {...base} status="not_started" />);
    expect(screen.getByText('Evaluating…')).toBeInTheDocument();
    expect(screen.queryByText(/\ds$/)).not.toBeInTheDocument();
  });

  it('shows a good completed result with cached note and plural errors', () => {
    render(<EvalStatusBar status="completed" score={0.85} pass={5} fail={1} error={2} isCached />);
    expect(screen.getByText('✓')).toBeInTheDocument();
    expect(screen.getByText('85%')).toBeInTheDocument();
    expect(screen.getByText(/5 passed · 1 failed/)).toBeInTheDocument();
    expect(screen.getByText(/2 errors/)).toBeInTheDocument();
    expect(screen.getByText(/reusing result/)).toBeInTheDocument();
  });

  it('shows a bad completed result with a single error', () => {
    render(<EvalStatusBar status="completed" score={0.4} pass={1} fail={3} error={1} />);
    expect(screen.getByText('✗')).toBeInTheDocument();
    expect(screen.getByText('40%')).toHaveClass('text-red-700');
    expect(screen.getByText(/1 error$/)).toBeInTheDocument();
    expect(screen.queryByText(/reusing result/)).not.toBeInTheDocument();
  });

  it('shows "Completed" when score is null', () => {
    render(<EvalStatusBar status="completed" score={null} pass={0} fail={0} />);
    expect(screen.getByText('Completed')).toBeInTheDocument();
    expect(screen.queryByText(/error/)).not.toBeInTheDocument();
  });

  it.each(['failed', 'error'])('shows failure bar for %s with counts', (status) => {
    render(<EvalStatusBar status={status} score={null} pass={0} fail={0} error={3} />);
    expect(screen.getByText('Eval failed')).toBeInTheDocument();
    expect(screen.getByText(/0 passed · 0 failed/)).toBeInTheDocument();
    expect(screen.getByText(/3 errors/)).toBeInTheDocument();
  });

  it('omits counts on failure when all are zero', () => {
    render(<EvalStatusBar status="failed" score={null} pass={0} fail={0} />);
    expect(screen.getByText('Eval failed')).toBeInTheDocument();
    expect(screen.queryByText(/passed/)).not.toBeInTheDocument();
  });

  it('shows counts on failure when only pass/fail are set', () => {
    const { rerender } = render(<EvalStatusBar status="failed" score={null} pass={2} fail={0} />);
    expect(screen.getByText(/2 passed · 0 failed/)).toBeInTheDocument();
    rerender(<EvalStatusBar status="failed" score={null} pass={0} fail={4} />);
    expect(screen.getByText(/0 passed · 4 failed/)).toBeInTheDocument();
  });

  it('shows the no-dataset warning', () => {
    render(<EvalStatusBar {...base} status="no_dataset" />);
    expect(screen.getByText('No dataset configured')).toBeInTheDocument();
  });
});
