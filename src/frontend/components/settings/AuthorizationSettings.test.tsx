import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { AuthorizationSettings } from './AuthorizationSettings';

function renderAt() {
  return render(
    <MemoryRouter initialEntries={['/settings']}>
      <Routes>
        <Route path="/settings" element={<AuthorizationSettings />} />
        <Route path="/consent" element={<div>Consent page</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return { ok, status, json: () => Promise.resolve(body) } as Response;
}

describe('AuthorizationSettings', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows a loading indicator, then granted status with details', async () => {
    const grantedAt = '2026-01-02T03:04:05Z';
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ hasConsent: true, grantedAt }));
    vi.stubGlobal('fetch', fetchMock);
    renderAt();
    expect(screen.getByRole('status', { name: 'Loading authorization status' })).toBeInTheDocument();

    expect(await screen.findByText('Authorization Granted')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('/auth/consent/status', { credentials: 'include' });
    expect(screen.getByText('You have authorized this agent to act on your behalf')).toBeInTheDocument();
    expect(screen.getByText(new Date(grantedAt).toLocaleString())).toBeInTheDocument();
    expect(screen.getByText('Granted Permissions')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Revoke Authorization' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Grant Authorization' })).not.toBeInTheDocument();
  });

  it('omits the granted date when absent', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ hasConsent: true, grantedAt: null })));
    renderAt();
    await screen.findByText('Authorization Granted');
    expect(screen.queryByText(/Authorized on/)).not.toBeInTheDocument();
  });

  it('shows not-authorized state and navigates to consent on grant', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ hasConsent: false, grantedAt: null })));
    renderAt();
    expect(await screen.findByText('Not Authorized')).toBeInTheDocument();
    expect(screen.getByText('This agent does not have your authorization')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Revoke Authorization' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Grant Authorization' }));
    expect(screen.getByText('Consent page')).toBeInTheDocument();
  });

  it('shows an error when the status request fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({}, false, 500)));
    renderAt();
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load authorization status');
    expect(screen.getByText('Not Authorized')).toBeInTheDocument();
  });

  it('revokes consent and navigates to the consent page', async () => {
    const user = userEvent.setup();
    let resolveRevoke!: (r: Response) => void;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ hasConsent: true, grantedAt: null }))
      .mockImplementationOnce(() => new Promise<Response>((r) => { resolveRevoke = r; }));
    vi.stubGlobal('fetch', fetchMock);
    renderAt();
    await user.click(await screen.findByRole('button', { name: 'Revoke Authorization' }));

    const busy = screen.getByRole('button', { name: /Revoking/ });
    expect(busy).toBeDisabled();
    expect(fetchMock).toHaveBeenLastCalledWith('/auth/consent/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: '{}',
    });

    resolveRevoke(jsonResponse({}));
    expect(await screen.findByText('Consent page')).toBeInTheDocument();
  });

  it('shows an error when revoke fails', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ hasConsent: true, grantedAt: null }))
        .mockResolvedValueOnce(jsonResponse({}, false, 500)),
    );
    renderAt();
    await user.click(await screen.findByRole('button', { name: 'Revoke Authorization' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Failed to revoke authorization');
    expect(screen.getByRole('button', { name: 'Revoke Authorization' })).toBeEnabled();
    expect(screen.queryByText('Consent page')).not.toBeInTheDocument();
  });

  it('shows a generic error when revoke rejects with a non-Error', async () => {
    const user = userEvent.setup();
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ hasConsent: true, grantedAt: null }))
        .mockRejectedValueOnce('boom'),
    );
    renderAt();
    await user.click(await screen.findByRole('button', { name: 'Revoke Authorization' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('An error occurred');
  });
});
