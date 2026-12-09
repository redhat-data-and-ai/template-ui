import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { EvalRunsTable } from '../EvalRunsTable';
import type { EvalHistoryRun } from '../eval-types';

function makeRun(i: number, score = 0.8): EvalHistoryRun {
  const d = new Date(Date.UTC(2024, 0, 20 - i, 12, 0, 0)).toISOString();
  return { eval_score: score, pass: 10 + i, fail: i, error: 0, config_hash: `h${i}`, created_at: d, completed_at: d };
}

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function okJson(body: unknown) {
  return { ok: true, json: async () => body } as Response;
}

describe('EvalRunsTable', () => {
  it('renders nothing when there are no runs', () => {
    const { container } = render(<EvalRunsTable runs={[]} onViewReport={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders rows with score colouring, Latest badge and no pagination for <= 5 runs', () => {
    render(<EvalRunsTable runs={[makeRun(0, 0.9), makeRun(1, 0.5)]} onViewReport={vi.fn()} />);
    const rows = screen.getAllByRole('button', { name: /View report for run/ });
    expect(rows).toHaveLength(2);
    expect(screen.getByText('90%')).toHaveClass('text-emerald-600');
    expect(screen.getByText('50%')).toHaveClass('text-red-600');
    expect(screen.getAllByText('Latest')).toHaveLength(1);
    expect(screen.queryByText(/Page 1 of/)).not.toBeInTheDocument();
  });

  it('paginates between pages', async () => {
    const user = userEvent.setup();
    const runs = Array.from({ length: 7 }, (_, i) => makeRun(i));
    render(<EvalRunsTable runs={runs} onViewReport={vi.fn()} />);
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /View report for run/ })).toHaveLength(2);
    expect(screen.queryByText('Latest')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Previous' }));
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();
  });

  it('clamps the page when runs shrink', async () => {
    const user = userEvent.setup();
    const runs = Array.from({ length: 7 }, (_, i) => makeRun(i));
    const { rerender } = render(<EvalRunsTable runs={runs} onViewReport={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Next' }));
    rerender(<EvalRunsTable runs={runs.slice(0, 3)} onViewReport={vi.fn()} />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /View report for run/ })).toHaveLength(3));
    expect(screen.getByText('Latest')).toBeInTheDocument();
  });

  it('fetches run detail on row click and calls onViewReport', async () => {
    const user = userEvent.setup();
    const detail = { eval_score: 0.9 };
    fetchMock.mockResolvedValue(okJson(detail));
    const onViewReport = vi.fn();
    const run = makeRun(0);
    render(<EvalRunsTable runs={[run]} onViewReport={onViewReport} />);
    await user.click(screen.getByRole('button', { name: /View report for run/ }));
    await waitFor(() => expect(onViewReport).toHaveBeenCalledWith(detail));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toContain(`/api/proxy/agent/evals/results?completed_at=${encodeURIComponent(run.completed_at)}`);
    expect(init).toMatchObject({ credentials: 'same-origin' });
  });

  it('opens the report via Enter and Space keys', async () => {
    fetchMock.mockResolvedValue(okJson({ a: 1 }));
    const onViewReport = vi.fn();
    render(<EvalRunsTable runs={[makeRun(0)]} onViewReport={onViewReport} />);
    const row = screen.getByRole('button', { name: /View report for run/ });
    fireEvent.keyDown(row, { key: 'Enter' });
    await waitFor(() => expect(onViewReport).toHaveBeenCalledTimes(1));
    fireEvent.keyDown(row, { key: ' ' });
    await waitFor(() => expect(onViewReport).toHaveBeenCalledTimes(2));
    fireEvent.keyDown(row, { key: 'a' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('ignores key presses bubbling from child elements', () => {
    render(<EvalRunsTable runs={[makeRun(0)]} onViewReport={vi.fn()} />);
    fireEvent.keyDown(screen.getByTitle('Download JSON'), { key: 'Enter' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('shows an error marker when the fetch returns non-ok', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue({ ok: false } as Response);
    const onViewReport = vi.fn();
    render(<EvalRunsTable runs={[makeRun(0)]} onViewReport={onViewReport} />);
    await user.click(screen.getByRole('button', { name: /View report for run/ }));
    expect(await screen.findByTitle('Failed to load report')).toBeInTheDocument();
    expect(onViewReport).not.toHaveBeenCalled();
  });

  it('shows an error marker when the fetch throws', async () => {
    const user = userEvent.setup();
    fetchMock.mockRejectedValue(new Error('boom'));
    render(<EvalRunsTable runs={[makeRun(0)]} onViewReport={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: /View report for run/ }));
    expect(await screen.findByTitle('Failed to load report')).toBeInTheDocument();
  });

  it('shows a loading marker and ignores a superseded request', async () => {
    let resolveFirst: (v: Response) => void = () => {};
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce(okJson({ second: true }));
    const onViewReport = vi.fn();
    const { container } = render(<EvalRunsTable runs={[makeRun(0), makeRun(1)]} onViewReport={onViewReport} />);
    const rows = screen.getAllByRole('button', { name: /View report for run/ });
    fireEvent.click(rows[0]);
    expect(container.querySelector('.animate-pulse')).not.toBeNull();
    fireEvent.click(rows[1]);
    await waitFor(() => expect(onViewReport).toHaveBeenCalledWith({ second: true }));
    resolveFirst(okJson({ first: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(onViewReport).toHaveBeenCalledTimes(1);
  });

  it('downloads the run as JSON without opening the report', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue(okJson({ x: 1 }));
    const createUrl = vi.fn(() => 'blob:abc');
    const revokeUrl = vi.fn();
    Object.assign(URL, { createObjectURL: createUrl, revokeObjectURL: revokeUrl });
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const onViewReport = vi.fn();
    const run = makeRun(0);
    render(<EvalRunsTable runs={[run]} onViewReport={onViewReport} />);
    await user.click(screen.getByTitle('Download JSON'));
    await waitFor(() => expect(clickSpy).toHaveBeenCalled());
    const anchor = clickSpy.mock.instances[0] as unknown as HTMLAnchorElement;
    expect(anchor.download).toBe(`eval-${run.completed_at}.json`);
    expect(createUrl).toHaveBeenCalledWith(expect.any(Blob));
    expect(revokeUrl).toHaveBeenCalledWith('blob:abc');
    expect(onViewReport).not.toHaveBeenCalled();
  });

  it('marks an error when download detail fails', async () => {
    const user = userEvent.setup();
    fetchMock.mockResolvedValue({ ok: false } as Response);
    render(<EvalRunsTable runs={[makeRun(0)]} onViewReport={vi.fn()} />);
    await user.click(screen.getByTitle('Download JSON'));
    expect(await screen.findByTitle('Failed to load report')).toBeInTheDocument();
  });

  it('ignores a download superseded by another request', async () => {
    let resolveFirst: (v: Response) => void = () => {};
    fetchMock
      .mockImplementationOnce(() => new Promise<Response>((r) => { resolveFirst = r; }))
      .mockResolvedValueOnce({ ok: false } as Response);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    render(<EvalRunsTable runs={[makeRun(0)]} onViewReport={vi.fn()} />);
    fireEvent.click(screen.getByTitle('Download JSON'));
    fireEvent.click(screen.getByTitle('Download JSON'));
    expect(await screen.findByTitle('Failed to load report')).toBeInTheDocument();
    resolveFirst(okJson({ late: true }));
    await new Promise((r) => setTimeout(r, 0));
    expect(clickSpy).not.toHaveBeenCalled();
  });
});
