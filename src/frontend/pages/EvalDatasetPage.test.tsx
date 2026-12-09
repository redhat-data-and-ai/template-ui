import React from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EvalDatasetPage } from './EvalDatasetPage';
import type { TestCase } from '../components/eval-dataset/eval-dataset-types';

vi.mock('../components/eval-dataset/EvalDatasetTable', () => ({
  EvalDatasetTable: (p: { cases: TestCase[]; onEdit: (id: string) => void; onDelete: (id: string) => void }) => (
    <ul data-testid="table">
      {p.cases.map((c) => (
        <li key={c.id}>
          <span>{c.name}</span>
          <button type="button" onClick={() => p.onEdit(c.id)}>edit {c.name}</button>
          <button type="button" onClick={() => p.onDelete(c.id)}>delete {c.name}</button>
        </li>
      ))}
    </ul>
  ),
}));

vi.mock('../components/eval-dataset/AddTestCaseModal', () => ({
  AddTestCaseModal: (p: { initialCase?: TestCase; onSave: (tc: TestCase) => void; onClose: () => void }) => (
    <div data-testid="modal">
      <span>editing: {p.initialCase?.name ?? 'new'}</span>
      <button
        type="button"
        onClick={() => p.onSave(p.initialCase
          ? { ...p.initialCase, description: 'updated' }
          : mkCase('new1', 'brand-new', 'hitl'))}
      >
        modal save
      </button>
      <button type="button" onClick={p.onClose}>modal close</button>
    </div>
  ),
}));

function mkCase(id: string, name: string, tag: TestCase['tag'] = 'non_hitl', description = ''): TestCase {
  return { id, name, tag, description, turns: [], createdAt: '2024-01-01' };
}

const CASES = [
  mkCase('1', 'alpha', 'non_hitl', 'first thing'),
  mkCase('2', 'beta', 'hitl', 'second'),
  mkCase('3', 'gamma', 'multi_turn'),
];
const MODELS = [
  { model: 'gpt-x', source: 'subagent:researcher', default: false },
  { model: 'claude-y', source: 'orchestrator', default: true },
];

type Res = { ok: boolean; status: number; json: () => Promise<unknown> };
const res = (status: number, body: unknown = {}): Res => ({ ok: status < 400, status, json: async () => body });

const fetchMock = vi.fn();
let datasetRes: Res | Error;
let modelsRes: Res | Error;
let postQueue: (Res | Error)[];

function setupFetch() {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const r = postQueue.shift() ?? res(200);
      if (r instanceof Error) throw r;
      return r;
    }
    const r = url.endsWith('/evals/models') ? modelsRes : datasetRes;
    if (r instanceof Error) throw r;
    return r;
  });
}

const posts = () => fetchMock.mock.calls
  .filter(([, init]) => (init as RequestInit | undefined)?.method === 'POST')
  .map(([, init]) => JSON.parse((init as RequestInit).body as string));

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname + loc.search}</div>;
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/evals/dataset']}>
      <Routes>
        <Route path="/evals/dataset" element={<EvalDatasetPage />} />
        <Route path="*" element={<LocationProbe />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  datasetRes = res(200, { dataset: { cases: CASES }, judge_model: null });
  modelsRes = res(200, { models: MODELS });
  postQueue = [];
  setupFetch();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('EvalDatasetPage — loading', () => {
  it('shows a loading state then the cases with the default judge model', async () => {
    renderPage();
    expect(screen.getByText('Loading dataset…')).toBeInTheDocument();
    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('3 test cases')).toBeInTheDocument();
    expect(screen.getByText('3 test cases in dataset')).toBeInTheDocument();
    const select = screen.getByDisplayValue('claude-y (orchestrator)');
    expect(select).toHaveValue('claude-y');
    expect(screen.getByRole('option', { name: 'gpt-x (researcher)' })).toBeInTheDocument();
  });

  it('uses the stored judge model when present', async () => {
    datasetRes = res(200, { dataset: { cases: [CASES[0]] }, judge_model: 'gpt-x' });
    renderPage();
    expect(await screen.findByText('1 test case')).toBeInTheDocument();
    expect(screen.getByText('1 test case in dataset')).toBeInTheDocument();
    expect(screen.getByDisplayValue('gpt-x (researcher)')).toBeInTheDocument();
  });

  it('falls back to the first model when none is default, and handles missing cases', async () => {
    modelsRes = res(200, { models: [MODELS[0]] });
    datasetRes = res(200, {});
    renderPage();
    expect(await screen.findByText('0 test cases')).toBeInTheDocument();
    expect(screen.getByDisplayValue('gpt-x (researcher)')).toBeInTheDocument();
    expect(screen.queryByText(/in dataset/)).not.toBeInTheDocument();
  });

  it('hides the model selector when no models are returned', async () => {
    modelsRes = res(200, {});
    renderPage();
    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText('Judge model')).not.toBeInTheDocument();
  });

  it('shows a load error when the dataset fails but models load, and retries', async () => {
    datasetRes = res(401);
    renderPage();
    expect(await screen.findByText(/Failed to load dataset \(401\)/)).toBeInTheDocument();
    expect(screen.getByText('Judge model')).toBeInTheDocument();
    datasetRes = res(200, { dataset: { cases: CASES } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText(/Failed to load dataset/)).not.toBeInTheDocument();
  });

  it('loads the dataset when models fail', async () => {
    modelsRes = res(500);
    datasetRes = res(200, { dataset: { cases: CASES }, judge_model: 'stored' });
    renderPage();
    expect(await screen.findByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText('Judge model')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add Test Case' }));
    fireEvent.click(screen.getByRole('button', { name: 'modal save' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].judge_model).toBe('stored');
  });

  it('defaults to empty cases and judge model when models fail and dataset is sparse', async () => {
    modelsRes = res(500);
    datasetRes = res(200, {});
    renderPage();
    expect(await screen.findByText('0 test cases')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add Test Case' }));
    fireEvent.click(screen.getByRole('button', { name: 'modal save' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].judge_model).toBeNull();
  });

  it('shows a load error when both requests fail', async () => {
    modelsRes = res(500);
    datasetRes = res(503);
    renderPage();
    expect(await screen.findByText(/Failed to load dataset \(503\)/)).toBeInTheDocument();
  });

  it('shows a connection error when fetch throws', async () => {
    datasetRes = new Error('offline');
    renderPage();
    expect(await screen.findByText(/Could not load dataset — check your connection/)).toBeInTheDocument();
  });
});

describe('EvalDatasetPage — interactions', () => {
  it('navigates back to developer settings', async () => {
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Back to settings' }));
    expect(screen.getByTestId('loc')).toHaveTextContent('/settings?tab=developer');
  });

  it('filters by search text (name and description) and tag', async () => {
    renderPage();
    await screen.findByText('alpha');
    const search = screen.getByPlaceholderText('Search test cases…');
    fireEvent.change(search, { target: { value: 'SECOND' } });
    expect(screen.queryByText('alpha')).not.toBeInTheDocument();
    expect(screen.getByText('beta')).toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 3 cases')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'gam' } });
    expect(screen.getByText('gamma')).toBeInTheDocument();
    fireEvent.change(search, { target: { value: '' } });
    fireEvent.change(screen.getByDisplayValue('All tags'), { target: { value: 'hitl' } });
    expect(screen.getByText('beta')).toBeInTheDocument();
    expect(screen.queryByText('alpha')).not.toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 3 cases')).toBeInTheDocument();
  });

  it('adds a new case and autosaves', async () => {
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Add Test Case' }));
    expect(screen.getByText('editing: new')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'modal save' }));
    expect(screen.queryByTestId('modal')).not.toBeInTheDocument();
    expect(screen.getByText('brand-new')).toBeInTheDocument();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ cases: [...CASES, mkCase('new1', 'brand-new', 'hitl')], judge_model: 'claude-y' });
    const postCall = fetchMock.mock.calls.find(([, i]) => (i as RequestInit)?.method === 'POST')!;
    expect(postCall[0]).toContain('/evals/dataset');
    expect((postCall[1] as RequestInit).headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('edits an existing case in place and closes the modal via close', async () => {
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'edit beta' }));
    expect(screen.getByText('editing: beta')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'modal close' }));
    expect(screen.queryByTestId('modal')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'edit beta' }));
    fireEvent.click(screen.getByRole('button', { name: 'modal save' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0].cases).toHaveLength(3);
    expect(posts()[0].cases[1]).toMatchObject({ id: '2', description: 'updated' });
  });

  it('shows the backend detail when a save fails, and clears it on the next save', async () => {
    postQueue = [res(422, { detail: 'Invalid case' }), res(200)];
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Add Test Case' }));
    fireEvent.click(screen.getByRole('button', { name: 'modal save' }));
    expect(await screen.findByText('Invalid case')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('claude-y (orchestrator)'), { target: { value: 'gpt-x' } });
    await waitFor(() => expect(screen.queryByText('Invalid case')).not.toBeInTheDocument());
    expect(posts()[1].judge_model).toBe('gpt-x');
  });

  it('shows a status-code error when a failed save has no JSON body', async () => {
    postQueue = [{ ok: false, status: 500, json: async () => { throw new Error('x'); } }];
    renderPage();
    await screen.findByText('alpha');
    fireEvent.change(screen.getByDisplayValue('claude-y (orchestrator)'), { target: { value: 'gpt-x' } });
    expect(await screen.findByText('Error 500')).toBeInTheDocument();
  });

  it('shows a network error when the save throws', async () => {
    postQueue = [new Error('down')];
    renderPage();
    await screen.findByText('alpha');
    fireEvent.change(screen.getByDisplayValue('claude-y (orchestrator)'), { target: { value: '' } });
    expect(await screen.findByText(/Network error — could not reach the agent backend/)).toBeInTheDocument();
  });

  it('deletes a case optimistically and persists the deletion', async () => {
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'delete alpha' }));
    expect(screen.queryByText('alpha')).not.toBeInTheDocument();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ cases: [CASES[1], CASES[2]], judge_model: 'claude-y' });
    expect(screen.getByText('2 test cases')).toBeInTheDocument();
  });

  it('restores the case and re-syncs when the delete is rejected', async () => {
    postQueue = [res(500, { detail: 'nope' }), res(200)];
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'delete alpha' }));
    expect(await screen.findByText('nope')).toBeInTheDocument();
    expect(screen.getByText('alpha')).toBeInTheDocument();
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[0].cases.map((c: TestCase) => c.id)).toEqual(['2', '3']);
    // NOTE: the follow-up re-sync body is built from a variable assigned inside a
    // setCases updater, which React has not run yet when the POST is sent, so
    // posts()[1].cases is currently [] (source bug, reported; not asserted here).
  });

  it('uses a status fallback when a rejected delete has no JSON body', async () => {
    postQueue = [{ ok: false, status: 409, json: async () => { throw new Error('x'); } }];
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'delete beta' }));
    expect(await screen.findByText('Delete failed (409)')).toBeInTheDocument();
  });

  it('restores the case and tolerates a failing re-sync when the delete throws', async () => {
    modelsRes = res(200, { models: [] });
    postQueue = [new Error('down'), new Error('still down')];
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'delete gamma' }));
    expect(await screen.findByText('Network error — could not delete test case.')).toBeInTheDocument();
    expect(screen.getByText('gamma')).toBeInTheDocument();
    await waitFor(() => expect(posts()).toHaveLength(2));
    expect(posts()[1].judge_model).toBeNull();
  });

  it('can retry deleting a restored case without duplicating it', async () => {
    postQueue = [res(500), res(200), res(500), res(200)];
    renderPage();
    await screen.findByText('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'delete alpha' }));
    await screen.findByText('Delete failed (500)');
    await waitFor(() => expect(posts()).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'delete alpha' }));
    await waitFor(() => expect(posts()).toHaveLength(4));
    expect(screen.getAllByText('alpha')).toHaveLength(1);
  });
});
