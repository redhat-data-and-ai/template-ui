import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal, ModalBody, ModalFooter, ModalHeader, ModalVariant } from '@patternfly/react-core';
import { ArrowLeft, KeyRound, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { ServiceAccountForm } from '../components/ServiceAccountForm';
import { deleteServiceAccount, listServiceAccounts } from '../services/service-accounts-api';
import { getWorkflow, listWorkflows } from '../services/workflows-api';

export function ServiceAccountsPage() {
  const [accounts, setAccounts] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [form, setForm] = useState<{ account?: string } | null>(null);
  const [removal, setRemoval] = useState<{ account: string; workflows: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const listRequest = useRef(0);

  async function refresh() {
    const request = ++listRequest.current;
    setLoading(true);
    setError('');
    try {
      const names = await listServiceAccounts();
      if (request === listRequest.current) setAccounts(names);
    } catch (err) {
      if (request === listRequest.current) {
        setError(err instanceof Error ? err.message : 'Unable to load service accounts.');
      }
    } finally {
      if (request === listRequest.current) setLoading(false);
    }
  }

  useEffect(() => { void refresh(); }, []);

  async function reviewDeletion(account: string) {
    setBusy(true);
    setError('');
    try {
      const workflows = await listWorkflows();
      const details = await Promise.all(workflows.map(({ name }) => getWorkflow(name)));
      setRemoval({ account, workflows: details.filter(wf => wf.service_account === account).map(wf => wf.name) });
    } catch {
      setError('Unable to check which schedules use this account. Try again before deleting it.');
    } finally {
      setBusy(false);
    }
  }

  async function removeAccount(account: string) {
    setBusy(true);
    setError('');
    try {
      await deleteServiceAccount(account);
      listRequest.current++;
      setLoading(false);
      setAccounts(current => current.filter(name => name !== account));
      setRemoval(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to delete the service account.');
    } finally {
      setBusy(false);
    }
  }

  function closeDeletion() {
    if (busy) return;
    setRemoval(null);
    setError('');
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <header className="shrink-0 border-b border-border bg-card/60 backdrop-blur-sm px-6 py-3">
        <div className="max-w-4xl mx-auto flex min-h-8.5 flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <Link to="/workflows" aria-label="Back to Workflow Schedules" className="inline-flex items-center justify-center rounded-md p-1.5 text-muted-foreground! no-underline! hover:bg-secondary/50 hover:text-foreground!">
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            </Link>
            <h1 className="text-lg font-semibold text-foreground flex items-center gap-2">
              <KeyRound className="w-5 h-5 shrink-0" aria-hidden="true" />
              Service Accounts
            </h1>
          </div>
          {!form && !removal && (
            <div className="flex items-center gap-2">
              <Button variant="plain" size="sm" onClick={refresh} aria-label="Refresh" className="!p-1.5" isDisabled={loading || busy}>
                <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
              </Button>
              <button
                type="button"
                onClick={() => setForm({})}
                disabled={loading || busy}
                className="flex items-center gap-1.5 rounded-lg bg-primary px-3 py-1.5 text-sm font-medium whitespace-nowrap text-primary-foreground transition-colors enabled:cursor-pointer enabled:hover:bg-primary/90 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground disabled:opacity-50"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                Create account
              </button>
            </div>
          )}
        </div>
      </header>
      <div className="mx-auto w-full max-w-4xl space-y-6 px-4 py-6 sm:px-6">
        {error && !removal && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {form && (
          <div className="rounded-xl border border-border bg-card">
            <ServiceAccountForm account={form.account} disclaimer={window.APP_DATA?.serviceAccountDisclaimer?.trim() ?? ''} onCancel={() => setForm(null)} onSaved={() => { setForm(null); void refresh(); }} />
          </div>
        )}
        {removal && (
          <Modal variant={ModalVariant.small} isOpen onClose={closeDeletion} aria-label="Delete service account" elementToFocus="#cancel-account-deletion">
            <ModalHeader title="Delete service account?" />
            <ModalBody>
              <p>This removes the saved credentials for <strong className="[overflow-wrap:anywhere]">{removal.account}</strong>.</p>
              {removal.workflows.length > 0 && (
                <div className="mt-4">
                  <p>Choose a different service account for these schedules before their next run.</p>
                  <ul className="mt-2! list-disc! pl-5!">{removal.workflows.map(name => <li key={name}>{name}</li>)}</ul>
                </div>
              )}
              {error && <p role="alert" className="mt-3 text-sm text-destructive">{error}</p>}
            </ModalBody>
            <ModalFooter>
              <Button id="cancel-account-deletion" variant="secondary" onClick={closeDeletion} isDisabled={busy}>Cancel</Button>
              <Button variant="danger" onClick={() => removeAccount(removal.account)} isDisabled={busy}>{busy ? 'Deleting…' : 'Delete account'}</Button>
            </ModalFooter>
          </Modal>
        )}
        {loading && <output className="block text-sm text-muted-foreground">Loading service accounts…</output>}
        {!loading && !error && accounts.length === 0 && <p className="text-sm text-muted-foreground">No service accounts registered.</p>}
        {accounts.length > 0 && (
          <ul className="m-0! flex list-none! flex-col gap-2 p-0!">
            {accounts.map(account => (
              <li key={account} className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4! py-3!">
                <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">{account}</span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setForm({ account })} isDisabled={busy || !!form || !!removal} aria-label={`Rotate credentials for ${account}`}>Rotate credentials</Button>
                  <Button variant="plain" size="sm" className="enabled:text-destructive! enabled:hover:bg-destructive/10!" onClick={() => reviewDeletion(account)} isDisabled={busy || !!form || !!removal} aria-label={`Delete ${account}`} title="Delete service account">
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
