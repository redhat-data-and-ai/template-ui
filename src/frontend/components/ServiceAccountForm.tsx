import { useState, type FormEvent } from 'react';
import { Button } from '@patternfly/react-core';
import { registerServiceAccount, rotateServiceAccount } from '../services/service-accounts-api';

export function ServiceAccountForm({ account, onSaved, onCancel }: {
  account?: string;
  onSaved: (name: string) => void;
  onCancel: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = account ?? String(data.get('name')).trim();
    const credentials = { username: String(data.get('username')), password: String(data.get('password')) };
    setBusy(true);
    setError('');
    try {
      if (account) await rotateServiceAccount(account, credentials);
      else await registerServiceAccount(name, credentials);
      form.reset();
      onSaved(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save the service account.');
    } finally {
      setBusy(false);
    }
  }

  const input = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm text-foreground';

  return (
    <form onSubmit={submit} className="space-y-4 p-6">
      <h2 className="text-base font-semibold">{account ? `Rotate credentials for ${account}` : 'Create service account'}</h2>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      {!account && (
        <label className="block space-y-1 text-sm font-medium">
          <span>Account name</span>
          <input name="name" required maxLength={63} pattern="[a-z0-9][a-z0-9._\-]{0,62}" className={input} autoFocus />
          <span className="block text-xs font-normal text-muted-foreground">Start with a lowercase letter or digit. Use lowercase letters, digits, dots, underscores, or hyphens.</span>
        </label>
      )}
      <label className="block space-y-1 text-sm font-medium">
        <span>Service account username</span>
        <input name="username" autoComplete="off" required className={input} autoFocus={!!account} />
      </label>
      <label className="block space-y-1 text-sm font-medium">
        <span>Service account password</span>
        <input name="password" type="password" autoComplete="new-password" required className={input} />
      </label>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onCancel} isDisabled={busy}>Cancel</Button>
        <Button type="submit" isDisabled={busy}>{busy ? 'Saving…' : account ? 'Save credentials' : 'Create account'}</Button>
      </div>
    </form>
  );
}
