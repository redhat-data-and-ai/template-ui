import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Button } from '@patternfly/react-core';
import { DisclaimerText } from './DisclaimerText';
import { registerServiceAccount, rotateServiceAccount } from '../services/service-accounts-api';

function formText(data: FormData, field: string): string {
  const value = data.get(field);
  return typeof value === 'string' ? value : '';
}

function submitLabel(busy: boolean, account?: string): string {
  if (busy) return 'Saving…';
  return account ? 'Save credentials' : 'Create account';
}

export function ServiceAccountForm({ account, disclaimer, onSaved, onCancel }: Readonly<{
  account?: string;
  /** Notice shown above the fields when creating an account. Blank shows nothing. */
  disclaimer?: string;
  onSaved: (name: string) => void;
  onCancel: () => void;
}>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const usernameRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  // Focus the first field the user has to fill: the password when rotating.
  useEffect(() => {
    (account ? passwordRef : usernameRef).current?.focus();
  }, [account]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const password = formText(data, 'password');
    setBusy(true);
    setError('');
    try {
      let name = account;
      if (name) await rotateServiceAccount(name, password);
      else name = await registerServiceAccount({ username: formText(data, 'username').trim(), password });
      form.reset();
      onSaved(name);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save the service account.');
    } finally {
      setBusy(false);
    }
  }

  const notice = account ? '' : disclaimer?.trim() ?? '';
  const input = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm leading-5 text-foreground';

  return (
    <form onSubmit={submit}>
      <div className="border-b border-border px-5 py-4 sm:px-6">
        <h2 className="text-base font-semibold leading-6">{account ? `Rotate credentials for ${account}` : 'Create service account'}</h2>
      </div>
      {notice && (
        <div className="border-b border-border px-5 py-4 sm:px-6">
          <DisclaimerText text={notice} testId="service-account-disclaimer" />
        </div>
      )}
      <div className="grid gap-5 px-5 py-5 sm:px-6">
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <label className="grid gap-2 text-sm font-medium">
          <span>Service account username</span>
          <input
            ref={usernameRef}
            name={account ? undefined : 'username'}
            autoComplete="off"
            defaultValue={account}
            readOnly={!!account}
            required={!account}
            maxLength={account ? undefined : 63}
            pattern={account ? undefined : String.raw`[a-z0-9][a-z0-9._\-]{0,62}`}
            title={account ? undefined : 'Start with a lowercase letter or digit. Use lowercase letters, digits, dots, underscores, or hyphens.'}
            className={`${input} read-only:bg-muted read-only:text-muted-foreground`}
          />
        </label>
        <label className="grid gap-2 text-sm font-medium">
          <span>Service account password</span>
          <input ref={passwordRef} name="password" type="password" autoComplete="new-password" required className={input} />
        </label>
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-border px-5 py-4 sm:px-6">
        <Button type="button" variant="secondary" onClick={onCancel} isDisabled={busy}>Cancel</Button>
        <Button type="submit" isDisabled={busy}>{submitLabel(busy, account)}</Button>
      </div>
    </form>
  );
}
