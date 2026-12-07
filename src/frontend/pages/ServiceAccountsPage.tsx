import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, Modal, ModalBody, ModalFooter, ModalHeader, ModalVariant } from '@patternfly/react-core';
import { ArrowLeft, Trash2 } from 'lucide-react';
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
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto max-w-4xl space-y-6 px-6 py-6">
        <Link to="/workflows" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Workflow Schedules
        </Link>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-semibold">Service Accounts</h1>
          {!form && !removal && (
            <div className="flex gap-2">
              <Button variant="secondary" onClick={refresh} isDisabled={loading || busy}>Refresh</Button>
              <Button onClick={() => setForm({})} isDisabled={loading || busy}>Create account</Button>
            </div>
          )}
        </div>
        {error && !removal && <p role="alert" className="text-sm text-destructive">{error}</p>}
        {form && (
          <div className="rounded-xl border border-border bg-card">
            <ServiceAccountForm account={form.account} onCancel={() => setForm(null)} onSaved={() => { setForm(null); void refresh(); }} />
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
        {loading && <p role="status" className="text-sm text-muted-foreground">Loading service accounts…</p>}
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
