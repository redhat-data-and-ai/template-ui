import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceAccountForm } from './ServiceAccountForm';
import { registerServiceAccount, rotateServiceAccount } from '../services/service-accounts-api';

vi.mock('../services/service-accounts-api', () => ({
  registerServiceAccount: vi.fn(),
  rotateServiceAccount: vi.fn(),
}));

describe('ServiceAccountForm', () => {
  const onSaved = vi.fn();
  const onCancel = vi.fn();

  beforeEach(() => {
    vi.mocked(registerServiceAccount).mockReset();
    vi.mocked(rotateServiceAccount).mockReset();
    onSaved.mockReset();
    onCancel.mockReset();
  });

  afterEach(cleanup);

  it('registers the username with the typed password', async () => {
    vi.mocked(registerServiceAccount).mockResolvedValue('reports');
    const user = userEvent.setup();
    render(<ServiceAccountForm onSaved={onSaved} onCancel={onCancel} />);

    expect(screen.getByRole('heading', { name: 'Create service account' })).toBeVisible();
    const username = screen.getByLabelText('Service account username');
    expect(username).toHaveAttribute('pattern', '[a-z0-9][a-z0-9._\\-]{0,62}');
    expect(username).toHaveAttribute('maxlength', '63');
    expect(username).not.toHaveAttribute('readonly');
    await user.type(username, 'reports');
    await user.type(screen.getByLabelText('Service account password'), 'fixture-password');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(registerServiceAccount).toHaveBeenCalledWith({ username: 'reports', password: 'fixture-password' });
    expect(onSaved).toHaveBeenCalledWith('reports');
    expect(screen.getByLabelText('Service account password')).toHaveValue('');
  });

  it('rotates credentials for an existing account', async () => {
    vi.mocked(rotateServiceAccount).mockResolvedValue(undefined);
    const user = userEvent.setup();
    render(<ServiceAccountForm account="reports" onSaved={onSaved} onCancel={onCancel} />);

    expect(screen.getByRole('heading', { name: 'Rotate credentials for reports' })).toBeVisible();
    const username = screen.getByLabelText('Service account username');
    expect(username).toHaveAttribute('readonly');
    expect(username).not.toHaveAttribute('pattern');
    await user.type(screen.getByLabelText('Service account password'), 'new-password');
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));

    expect(rotateServiceAccount).toHaveBeenCalledWith('reports', 'new-password');
    expect(registerServiceAccount).not.toHaveBeenCalled();
    expect(onSaved).toHaveBeenCalledWith('reports');
  });

  it('shows "Saving…" and disables the buttons while a request is pending', async () => {
    let finish!: () => void;
    vi.mocked(rotateServiceAccount).mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
    const user = userEvent.setup();
    render(<ServiceAccountForm account="reports" onSaved={onSaved} onCancel={onCancel} />);

    await user.type(screen.getByLabelText('Service account password'), 'new-password');
    await user.click(screen.getByRole('button', { name: 'Save credentials' }));
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    finish();
    expect(await screen.findByRole('button', { name: 'Save credentials' })).toBeEnabled();
  });

  it.each([
    [new Error('That login is not recognized as a service account.'), 'That login is not recognized as a service account.'],
    ['boom', 'Unable to save the service account.'],
  ])('shows an error and keeps the form when saving fails (%s)', async (failure, message) => {
    vi.mocked(registerServiceAccount).mockRejectedValue(failure);
    const user = userEvent.setup();
    render(<ServiceAccountForm onSaved={onSaved} onCancel={onCancel} />);

    await user.type(screen.getByLabelText('Service account username'), 'reports');
    await user.type(screen.getByLabelText('Service account password'), 'pw');
    await user.click(screen.getByRole('button', { name: 'Create account' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Service account password')).toHaveValue('pw');
    expect(screen.getByRole('button', { name: 'Create account' })).toBeEnabled();
  });

  it('focuses the username when creating an account', () => {
    render(<ServiceAccountForm onSaved={onSaved} onCancel={onCancel} />);

    expect(screen.getByLabelText('Service account username')).toHaveFocus();
  });

  it('focuses the password when rotating credentials', () => {
    render(<ServiceAccountForm account="reports" onSaved={onSaved} onCancel={onCancel} />);

    expect(screen.getByLabelText('Service account password')).toHaveFocus();
  });

  it('calls onCancel', async () => {
    const user = userEvent.setup();
    render(<ServiceAccountForm onSaved={onSaved} onCancel={onCancel} />);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
  it('shows the disclaimer between the heading and the fields when creating an account', () => {
    render(<ServiceAccountForm disclaimer={'  Use a dedicated account.  '} onSaved={onSaved} onCancel={onCancel} />);

    const notice = screen.getByTestId('service-account-disclaimer');
    expect(notice).toHaveTextContent('Use a dedicated account.');
    expect(screen.getByRole('heading', { name: 'Create service account' }).compareDocumentPosition(notice) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(notice.compareDocumentPosition(screen.getByLabelText('Service account username')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it.each([undefined, '', '   \n '])('shows no disclaimer when it is blank (%j)', (disclaimer) => {
    render(<ServiceAccountForm disclaimer={disclaimer} onSaved={onSaved} onCancel={onCancel} />);
    expect(screen.queryByTestId('service-account-disclaimer')).toBeNull();
  });

  it('does not show the disclaimer when rotating credentials', () => {
    render(<ServiceAccountForm account="reports" disclaimer="Use a dedicated account." onSaved={onSaved} onCancel={onCancel} />);
    expect(screen.queryByTestId('service-account-disclaimer')).toBeNull();
  });
});
