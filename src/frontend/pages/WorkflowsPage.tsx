import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '@patternfly/react-core';
import {
  ArrowLeft, Workflow, Plus, Play, Pause, Trash2, RefreshCw, Clock,
  ChevronDown, ChevronRight, CheckCircle2, XCircle, AlertCircle, Bell, History, Pencil,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { buildAppPath } from '../lib/app-paths';
import { ServiceAccountForm } from '../components/ServiceAccountForm';
import { isPrivilegedUser } from '../lib/role-utils';
import { listServiceAccounts } from '../services/service-accounts-api';
import {
  listWorkflows,
  getWorkflow,
  getWorkflowQuota,
  createWorkflow,
  updateWorkflow,
  triggerWorkflow,
  pauseWorkflow,
  resumeWorkflow,
  deleteWorkflow,
  listWorkflowRuns,
  type WorkflowSummary,
  type WorkflowRun,
  type WorkflowQuota,
  type NotificationConfig,
} from '../services/workflows-api';

const RUN_HISTORY_REFRESH_MS = 3_000;

function parseDate(value?: string | null): Date | undefined {
  if (!value) return;
  const date = new Date(value.replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T'));
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function formatDate(d?: string | null): string {
  return parseDate(d)?.toLocaleString() ?? '—';
}

function relativeTime(d?: string | null): string {
  const date = parseDate(d);
  if (!date) return '—';
  const mins = Math.floor((Date.now() - date.getTime()) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatDuration(startTime: string, closeTime?: string | null): string | undefined {
  const start = parseDate(startTime);
  const end = parseDate(closeTime);
  if (!start || !end || end < start) return;
  const seconds = Math.round((end.getTime() - start.getTime()) / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m ${seconds % 60}s`;
  return `${seconds}s`;
}

function statusIcon(status: string) {
  const s = status.toLowerCase();
  if (s.includes('completed') || s.includes('2')) return <CheckCircle2 className="w-3.5 h-3.5 text-green-400" />;
  if (s.includes('failed') || s.includes('3')) return <XCircle className="w-3.5 h-3.5 text-red-400" />;
  if (s.includes('running') || s.includes('1')) {
    return (
      <span className="inline-flex size-4 shrink-0 items-center justify-center overflow-clip" aria-hidden="true">
        <RefreshCw className="w-3.5 h-3.5 text-blue-400 animate-spin" />
      </span>
    );
  }
  if (s.includes('timed_out') || s.includes('timeout')) return <AlertCircle className="w-3.5 h-3.5 text-orange-400" />;
  if (s.includes('canceled') || s.includes('terminated') || s === '4' || s === '5') return <XCircle className="w-3.5 h-3.5 text-yellow-400" />;
  return <AlertCircle className="w-3.5 h-3.5 text-muted-foreground" />;
}

function statusLabel(status: string): string {
  const s = status.toLowerCase();
  if (s.includes('2') || s.includes('completed')) return 'Completed';
  if (s.includes('3') || s.includes('failed')) return 'Failed';
  if (s.includes('1') || s.includes('running')) return 'Running';
  if (s === '4' || s.includes('canceled')) return 'Canceled';
  if (s === '5' || s.includes('terminated')) return 'Terminated';
  if (s.includes('timed_out') || s.includes('timeout')) return 'Timed Out';
  return status;
}

type ScheduleStatus = 'active' | 'paused';
type ScheduleStatusChange = { id: string; status: ScheduleStatus };

function WorkflowCard({ wf, onAction }: Readonly<{
  wf: WorkflowSummary;
  onAction: (statusChange?: ScheduleStatusChange) => Promise<void>;
}>) {
  const [expanded, setExpanded] = useState(false);
  const [runs, setRuns] = useState<WorkflowRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);
  const [editing, setEditing] = useState(false);
  const [actionError, setActionError] = useState('');
  const [actionStatus, setActionStatus] = useState('');
  const [actionPending, setActionPending] = useState(false);

  useEffect(() => {
    if (!expanded) return;
    let stopped = false;
    let timer: number;

    const poll = async (showLoading: boolean) => {
      if (showLoading) setLoadingRuns(true);
      try {
        const data = await listWorkflowRuns(wf.name);
        if (!stopped) setRuns(data);
      } catch {
        if (!stopped && showLoading) setRuns([]);
      } finally {
        if (!stopped) {
          setLoadingRuns(false);
          timer = window.setTimeout(() => void poll(false), RUN_HISTORY_REFRESH_MS);
        }
      }
    };
    void poll(true);

    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [expanded, wf.name]);

  const act = async (fn: (id: string) => Promise<void>, feedback: {
    pending: string;
    success?: string;
    status?: ScheduleStatus;
  }) => {
    setActionError('');
    setActionStatus(feedback.pending);
    setActionPending(true);
    try {
      await fn(wf.name);
      await onAction(feedback.status ? { id: wf.id, status: feedback.status } : undefined);
      setActionStatus(feedback.success ?? '');
    } catch (err) {
      setActionStatus('');
      setActionError(err instanceof Error ? err.message : 'Action failed');
    } finally {
      setActionPending(false);
    }
  };

  const failCount = runs.filter(r => statusLabel(r.status) === 'Failed').length;

  return (
    <div className="rounded-lg border border-border bg-card overflow-hidden transition-colors">
      {/* Card header — expansion and actions are siblings, not nested */}
      <div className="flex items-start justify-between gap-4 p-4 hover:bg-secondary/20 transition-colors">
        <button
          type="button"
          className="min-w-0 flex-1 cursor-pointer text-left"
          onClick={() => setExpanded(open => !open)}
          aria-expanded={expanded}
          aria-label={`${wf.name} schedule, ${wf.status}`}
        >
          <div className="flex items-center gap-2 mb-1.5">
            {expanded
              ? <ChevronDown className="w-4 h-4 text-muted-foreground shrink-0" />
              : <ChevronRight className="w-4 h-4 text-muted-foreground shrink-0" />
            }
            <Clock className="w-4 h-4 text-muted-foreground shrink-0" />
            <span className="text-sm font-medium text-foreground truncate">{wf.name}</span>
            <span className={cn(
              'text-[11px] px-1.5 py-0.5 rounded font-medium shrink-0',
              wf.status === 'active'
                ? 'bg-green-500/15 text-green-400'
                : 'bg-yellow-500/15 text-yellow-400',
            )}>
              {wf.status.toUpperCase()}
            </span>
            {failCount > 0 && (
              <span className="flex items-center gap-0.5 text-[11px] px-1.5 py-0.5 rounded bg-red-500/15 text-red-400 font-medium shrink-0">
                <Bell className="w-3 h-3" /> {failCount} failed
              </span>
            )}
          </div>
          <div className="text-xs text-muted-foreground space-y-0.5 ml-6">
            {wf.cron && (
              <div>Schedule: <code className="bg-secondary/60 px-1 py-0.5 rounded text-[11px]">{wf.cron}</code></div>
            )}
            <div className="flex gap-4">
              <span>Next: {wf.next_run === 'not scheduled' ? 'Not scheduled' : formatDate(wf.next_run)}</span>
              <span>Last: {!wf.last_run || wf.last_run === 'never' ? 'Never' : relativeTime(wf.last_run)}</span>
            </div>
          </div>
        </button>
        <fieldset className="flex items-center gap-0.5 shrink-0 border-0 p-0 m-0 min-w-0" aria-label="Schedule actions">
          <Button variant="plain" size="sm" className="!p-1.5" aria-label="Run now" title="Run now" isDisabled={actionPending} onClick={() => act(triggerWorkflow, { pending: 'Requesting run…', success: 'Run requested.' })}>
            <Play className="w-3.5 h-3.5" />
          </Button>
          {wf.status === 'active' ? (
            <Button variant="plain" size="sm" className="!p-1.5" aria-label="Pause" title="Pause schedule" isDisabled={actionPending} onClick={() => act(pauseWorkflow, { pending: 'Pausing schedule…', status: 'paused' })}>
              <Pause className="w-3.5 h-3.5" />
            </Button>
          ) : (
            <Button variant="plain" size="sm" className="!p-1.5" aria-label="Resume" title="Resume schedule" isDisabled={actionPending} onClick={() => act(resumeWorkflow, { pending: 'Resuming schedule…', status: 'active' })}>
              <Play className="w-3.5 h-3.5 text-green-400" />
            </Button>
          )}
          <Button variant="plain" size="sm" className="!p-1.5" aria-label="Edit" onClick={() => setEditing(true)}>
            <Pencil className="w-3.5 h-3.5" />
          </Button>
          <Button
            variant="plain" size="sm" className="!p-1.5 hover:text-destructive" aria-label="Delete" isDisabled={actionPending}
            onClick={() => { if (confirm('Delete this schedule?')) act(deleteWorkflow, { pending: 'Deleting schedule…' }); }}
          >
            <Trash2 className="w-3.5 h-3.5" />
          </Button>
        </fieldset>
      </div>

      <output className={cn('block', actionStatus && 'px-4 pb-3')}>
        {actionStatus && (
          <span className="inline-flex items-center gap-1.5 rounded-md bg-secondary/50 px-2 py-1 text-xs text-muted-foreground">
            {actionPending
              ? <Clock className="size-3 shrink-0" aria-hidden="true" />
              : <CheckCircle2 className="size-3 shrink-0 text-green-400" aria-hidden="true" />}
            {actionStatus}
          </span>
        )}
      </output>

      {/* Action error banner */}
      {actionError && (
        <div className="px-4 py-2 bg-destructive/10 border-t border-destructive/20 text-destructive text-xs">
          {actionError}
        </div>
      )}

      {expanded && (
        <div className="grid gap-4 border-t border-border bg-secondary/15 p-4 sm:p-5">
          {runs.length > 0 && (
            <section className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
              <div className="flex items-center gap-2.5 border-b border-border px-4 py-3 sm:px-5">
                <Bell className="size-4 text-muted-foreground" aria-hidden="true" />
                <h2 className="text-sm! font-semibold! text-foreground">Recent Notifications</h2>
              </div>
              <ul className="m-0! list-none! divide-y divide-border/60 p-0!">
                {runs.slice(0, 5).map((run) => (
                  <li key={run.run_id} className="flex items-center gap-3 px-4! py-2.5! text-sm sm:px-5!">
                    {statusIcon(run.status)}
                    <span className="min-w-0 flex-1 text-foreground">
                      {statusLabel(run.status) === 'Completed' && 'Workflow completed successfully'}
                      {statusLabel(run.status) === 'Failed' && 'Workflow failed'}
                      {statusLabel(run.status) === 'Running' && 'Workflow is running...'}
                      {statusLabel(run.status) === 'Canceled' && 'Workflow was canceled'}
                      {!['Completed', 'Failed', 'Running', 'Canceled'].includes(statusLabel(run.status)) && `Status: ${statusLabel(run.status)}`}
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(run.start_time)}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          <section className="min-w-0 overflow-hidden rounded-lg border border-border bg-card">
            <div className="flex items-center gap-2.5 border-b border-border px-4 py-3 sm:px-5">
              <History className="size-4 text-muted-foreground" aria-hidden="true" />
              <h2 className="text-sm! font-semibold! text-foreground">Past Runs {runs.length > 0 && (
                <span className="ms-1 rounded-md bg-secondary px-1.5 py-0.5 text-xs font-medium text-muted-foreground">{runs.length}</span>
              )}</h2>
            </div>
            {loadingRuns && (
              <p className="px-4! py-4! text-sm text-muted-foreground sm:px-5!">Loading runs…</p>
            )}
            {!loadingRuns && runs.length === 0 && (
              <p className="px-4! py-4! text-sm text-muted-foreground sm:px-5!">No runs yet. Choose Run now to start one.</p>
            )}
            {!loadingRuns && runs.length > 0 && (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[34rem] text-sm" aria-label="Past runs">
                  <thead>
                    <tr className="border-b border-border bg-secondary/30 text-xs text-muted-foreground">
                      <th scope="col" className="px-4! py-2.5! text-left! font-medium! sm:px-5!">Status</th>
                      <th scope="col" className="px-4! py-2.5! text-left! font-medium!">Run ID</th>
                      <th scope="col" className="px-4! py-2.5! text-left! font-medium!">Started</th>
                      <th scope="col" className="px-4! py-2.5! text-right! font-medium! sm:px-5!">Duration</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((run) => {
                      const label = statusLabel(run.status);
                      const duration = formatDuration(run.start_time, run.close_time)
                        ?? (label === 'Running' ? 'In progress' : '—');
                      return (
                        <tr key={run.run_id} className="border-b border-border/60 last:border-0 hover:bg-secondary/25">
                          <td className="px-4! py-3! whitespace-nowrap sm:px-5!">
                            <div className="flex items-center gap-2 font-medium">
                              {statusIcon(run.status)}
                              <span className={cn(
                                label === 'Completed' && 'text-green-400',
                                label === 'Failed' && 'text-red-400',
                                label === 'Running' && 'text-blue-400',
                              )}>
                                {label}
                              </span>
                            </div>
                          </td>
                          <td className="px-4! py-3! whitespace-nowrap font-mono text-xs text-muted-foreground" title={run.run_id}>
                            {run.run_id.length > 20 ? `${run.run_id.slice(0, 20)}…` : run.run_id}
                          </td>
                          <td className="px-4! py-3! whitespace-nowrap text-muted-foreground">{formatDate(run.start_time)}</td>
                          <td className="px-4! py-3! text-right! whitespace-nowrap tabular-nums text-muted-foreground sm:px-5!">{duration}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
      {editing && (
        <EditModal wf={wf} onClose={() => setEditing(false)} onSaved={() => { setEditing(false); onAction(); }} />
      )}
    </div>
  );
}

function EditModal({ wf, onClose, onSaved }: Readonly<{ wf: WorkflowSummary; onClose: () => void; onSaved: () => void }>) {
  const [detail, setDetail] = useState<{
    name: string; cron: string; prompt: string; description: string;
    service_account: string; timeout_minutes: number; retries: number;
    auto_approve?: boolean; notification?: NotificationConfig; timezone?: string;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [fetchError, setFetchError] = useState('');

  useEffect(() => {
    getWorkflow(wf.name)
      .then((d) => {
        setDetail({
          name: d.name,
          cron: d.cron || '',
          prompt: d.prompt,
          description: d.description,
          service_account: d.service_account,
          timeout_minutes: d.timeout_minutes,
          retries: d.retries,
          auto_approve: d.auto_approve,
          notification: d.notification,
          timezone: d.schedule?.timezone,
        });
      })
      .catch((err) => {
        setFetchError(err instanceof Error ? err.message : 'Failed to load schedule details');
      })
      .finally(() => setLoading(false));
  }, [wf.name]);

  if (loading) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm">
        <div className="bg-card border border-border rounded-xl p-6 text-sm text-muted-foreground">Loading schedule...</div>
      </div>
    );
  }

  if (fetchError || !detail) {
    return (
      <dialog
        open
        className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 backdrop-blur-sm m-0 w-full h-full border-none"
        onClose={onClose}
        aria-label="Schedule load error"
      >
        <div className="bg-card border border-border rounded-xl p-6 max-w-sm mx-auto">
          <p className="text-sm text-destructive mb-3">{fetchError || 'Could not load workflow details.'}</p>
          <button type="button" onClick={onClose} autoFocus className="px-3 py-1.5 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors cursor-pointer">
            Close
          </button>
        </div>
      </dialog>
    );
  }

  return (
    <CreateModal
      onClose={onClose}
      onCreated={onSaved}
      editMode={detail}
    />
  );
}

export function WorkflowsPage() {
  const navigate = useNavigate();
  const [workflows, setWorkflows] = useState<WorkflowSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [quota, setQuota] = useState<WorkflowQuota | null>(null);

  const latestRequest = useRef(0);
  const acknowledgedStatuses = useRef(new Map<string, ScheduleStatus>());
  const refresh = useCallback(async (statusChange?: ScheduleStatusChange) => {
    const requestId = ++latestRequest.current;
    if (statusChange) {
      const { id, status } = statusChange;
      acknowledgedStatuses.current.set(id, status);
      setWorkflows(current => current.map(wf => wf.id === id ? { ...wf, status } : wf));
    }
    setLoading(true);
    setError('');
    try {
      const [result, q] = await Promise.all([listWorkflows(), getWorkflowQuota()]);
      if (requestId === latestRequest.current) {
        const remaining = new Map<string, ScheduleStatus>();
        const schedules = result.map(wf => {
          const status = acknowledgedStatuses.current.get(wf.id);
          if (!status || status === wf.status) return wf;
          remaining.set(wf.id, status);
          return { ...wf, status };
        });
        acknowledgedStatuses.current = remaining;
        setWorkflows(schedules);
        setQuota(q);
      }
    } catch (err) {
      if (requestId === latestRequest.current) {
        setError(err instanceof Error ? err.message : 'Failed to load schedules');
      }
    } finally {
      if (requestId === latestRequest.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const refreshFromServer = () => {
    acknowledgedStatuses.current.clear();
    void refresh();
  };

  // Proactive token refresh every 4 minutes to prevent 401 on long sessions
  useEffect(() => {
    const interval = setInterval(() => {
      fetch(buildAppPath('/auth/refresh'), { credentials: 'include' }).catch(() => {});
    }, 4 * 60 * 1000);
    return () => clearInterval(interval);
  }, []);

  const atLimit = quota !== null && !quota.can_create;

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      <div className="shrink-0 border-b border-border bg-card/60 backdrop-blur-sm px-6 py-3">
        <div className="max-w-4xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Button variant="plain" size="sm" onClick={() => navigate('/')} aria-label="Back to home" className="!p-1.5">
              <ArrowLeft className="w-4 h-4" aria-hidden="true" />
            </Button>
            <h1 className="text-lg font-semibold text-foreground flex items-center gap-2">
              <Workflow className="w-5 h-5" aria-hidden="true" />
              Workflow Schedules
            </h1>
          </div>
          <div className="flex items-center gap-2">
            {isPrivilegedUser() && (
              <Link to="/service-accounts" className="rounded-lg border border-border px-3 py-1.5 text-sm font-medium text-foreground! no-underline! hover:bg-secondary/50">
                Service Accounts
              </Link>
            )}
            <Button variant="plain" size="sm" onClick={refreshFromServer} aria-label="Refresh" className="!p-1.5">
              <RefreshCw className={cn('w-4 h-4', loading && 'animate-spin')} aria-hidden="true" />
            </Button>
            {quota && quota.limit > 0 && (
              <span className={cn(
                'text-xs px-2 py-1 rounded',
                atLimit ? 'bg-destructive/10 text-destructive' : 'bg-muted text-muted-foreground',
              )}>
                {quota.used}/{quota.limit} schedules
              </span>
            )}
            <button
              type="button"
              onClick={() => !atLimit && setShowCreate(true)}
              disabled={atLimit}
              title={atLimit ? `Schedule limit reached (${quota?.used}/${quota?.limit}). Delete an existing schedule to create a new one.` : 'Create a new schedule'}
              className={cn(
                'px-3 py-1.5 rounded-lg text-sm font-medium transition-colors flex items-center gap-1.5',
                atLimit
                  ? 'bg-muted text-muted-foreground cursor-not-allowed opacity-50'
                  : 'bg-primary text-primary-foreground hover:bg-primary/90 cursor-pointer',
              )}
            >
              <Plus className="w-3.5 h-3.5" />
              Create Schedule
            </button>
          </div>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto">
        <div className="max-w-4xl mx-auto px-6 py-6">
          {error && (
            <div className="mb-4 p-3 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-sm">{error}</div>
          )}

          {atLimit && (
            <div className="mb-4 p-3 rounded-lg bg-yellow-500/10 border border-yellow-500/20 text-yellow-300 text-sm flex items-center gap-2">
              <AlertCircle className="w-4 h-4 shrink-0" />
              Schedule limit reached ({quota.used}/{quota.limit}). Delete an existing schedule to create a new one.
            </div>
          )}

          {!loading && workflows.length === 0 && !error && (
            <div className="flex flex-col items-center justify-center py-20 text-center">
              <div className="w-14 h-14 rounded-full bg-muted/50 flex items-center justify-center mb-4">
                <Workflow className="w-7 h-7 text-muted-foreground/50" />
              </div>
              <h3 className="text-base font-medium text-foreground mb-1">No schedules yet</h3>
              <p className="text-sm text-muted-foreground mb-5 max-w-sm">
                Create a schedule for your agent, or ask in chat: &quot;Schedule a weekly report&quot;.
              </p>
              <button
                type="button"
                onClick={() => !atLimit && setShowCreate(true)}
                disabled={atLimit}
                className={cn(
                  'px-4 py-2 rounded-lg text-sm font-medium transition-colors flex items-center gap-2',
                  atLimit
                    ? 'bg-muted text-muted-foreground cursor-not-allowed opacity-50'
                    : 'bg-primary text-primary-foreground hover:bg-primary/90 cursor-pointer',
                )}
              >
                <Plus className="w-4 h-4" /> Create your first schedule
              </button>
            </div>
          )}

          <div className="space-y-3">
            {workflows.map((wf) => (
              <WorkflowCard key={wf.id} wf={wf} onAction={refresh} />
            ))}
          </div>
        </div>
      </div>

      {showCreate && (
        <CreateModal onClose={() => setShowCreate(false)} onCreated={() => { setShowCreate(false); refresh(); }} />
      )}
    </div>
  );
}

function parseNumber(value: string, fallback: number): number {
  if (!value.trim()) return fallback;
  const n = Number(value);
  return Number.isNaN(n) ? fallback : n;
}

function isValidEmail(email: string): boolean {
  const trimmed = email.trim();
  if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(trimmed)) return false;
  const local = trimmed.split('@')[0];
  if (local.startsWith('"') && local.endsWith('"') && local.length >= 3) return true;
  return !/\.\./.test(local);
}

function emailRecipientsError(emailRecipients: string): string | undefined {
  const emails = emailRecipients.split(',').map(e => e.trim()).filter(Boolean);
  if (!emails.length) return 'At least one email recipient is required when email notifications are enabled.';
  const invalid = emails.filter(e => !isValidEmail(e));
  return invalid.length ? `Invalid email address: ${invalid.join(', ')}` : undefined;
}

/** Default Array.prototype.sort order (UTF-16 code units), as an explicit comparator. */
function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function submitLabel(busy: boolean, isEdit: boolean): string {
  if (busy) return isEdit ? 'Saving...' : 'Creating...';
  return isEdit ? 'Save Changes' : 'Create Schedule';
}

type Frequency = 'interval' | 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';

const FREQUENCY_LABELS: Record<Frequency, string> = {
  interval: 'Every N minutes',
  hourly: 'Hourly',
  daily: 'Daily',
  weekly: 'Weekly',
  monthly: 'Monthly',
  custom: 'Custom (cron)',
};

const INTERVAL_OPTIONS = [5, 10, 15, 30] as const;

const DAYS_OF_WEEK = [
  { value: 'MON', label: 'Mon' },
  { value: 'TUE', label: 'Tue' },
  { value: 'WED', label: 'Wed' },
  { value: 'THU', label: 'Thu' },
  { value: 'FRI', label: 'Fri' },
  { value: 'SAT', label: 'Sat' },
  { value: 'SUN', label: 'Sun' },
] as const;

const MONTHS = [
  { value: '1', label: 'Jan' }, { value: '2', label: 'Feb' },
  { value: '3', label: 'Mar' }, { value: '4', label: 'Apr' },
  { value: '5', label: 'May' }, { value: '6', label: 'Jun' },
  { value: '7', label: 'Jul' }, { value: '8', label: 'Aug' },
  { value: '9', label: 'Sep' }, { value: '10', label: 'Oct' },
  { value: '11', label: 'Nov' }, { value: '12', label: 'Dec' },
] as const;

const MONTH_PRESETS: { label: string; months: string[] }[] = [
  { label: 'Every month', months: [] },
  { label: 'Quarterly', months: ['1', '4', '7', '10'] },
  { label: 'Half-yearly', months: ['1', '7'] },
  { label: 'Yearly', months: ['1'] },
];

const DAYS_IN_MONTH: Record<string, number> = {
  '1': 31, '2': 29, '3': 31, '4': 30, '5': 31, '6': 30,
  '7': 31, '8': 31, '9': 30, '10': 31, '11': 30, '12': 31,
};

function maxDaysForMonths(selected: string[]): number {
  if (selected.length === 0) return 31;
  return Math.min(...selected.map(m => DAYS_IN_MONTH[m] ?? 31));
}

const TIMEZONES = [
  'UTC',
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'Europe/London',
  'Europe/Berlin',
  'Asia/Kolkata',
  'Asia/Tokyo',
  'Asia/Shanghai',
  'Australia/Sydney',
];

function buildCron(freq: Frequency, minute: number, hour: number, daysOfWeek: string[], dayOfMonth: number, interval: number, months: string[]): string | null {
  const monField = months.length > 0 ? [...months].sort((a, b) => Number(a) - Number(b)).join(',') : '*';
  switch (freq) {
    case 'interval': return `*/${interval} * * * *`;
    case 'hourly': return `${minute} * * * *`;
    case 'daily': return `${minute} ${hour} * * *`;
    case 'weekly': return `${minute} ${hour} * * ${daysOfWeek.join(',')}`;
    case 'monthly': return `${minute} ${hour} ${dayOfMonth} ${monField} *`;
    case 'custom': return null;
  }
}

const DOW_MAP: Record<string, string> = { '0': 'SUN', '1': 'MON', '2': 'TUE', '3': 'WED', '4': 'THU', '5': 'FRI', '6': 'SAT', '7': 'SUN' };
const DOW_NAMES = new Set(['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN']);
function expandDowRange(token: string): string[] | null {
  const resolved = DOW_MAP[token] ?? token.toUpperCase();
  if (DOW_NAMES.has(resolved)) return [resolved];
  const rangeMatch = token.match(/^(\d)-(\d)$/);
  if (rangeMatch) {
    const start = Number.parseInt(rangeMatch[1], 10);
    const end = Number.parseInt(rangeMatch[2], 10);
    if (start >= 0 && end <= 7 && start <= end) {
      const result: string[] = [];
      for (let i = start; i <= end; i++) {
        const day = DOW_MAP[String(i)];
        if (day) result.push(day);
      }
      return result.length > 0 ? result : null;
    }
  }
  return null;
}

const DEFAULTS: { frequency: Frequency; minute: number; hour: number; daysOfWeek: string[]; dayOfMonth: number; interval: number; months: string[] } =
  { frequency: 'daily', minute: 0, hour: 9, daysOfWeek: ['MON'], dayOfMonth: 1, interval: 30, months: [] };

function isStrictInt(s: string): boolean {
  return /^\d+$/.test(s);
}

function parseMonthField(monF: string): string[] | null {
  if (monF === '*') return [];
  const tokens = monF.split(',');
  const result: string[] = [];
  for (const t of tokens) {
    if (!isStrictInt(t)) return null;
    const v = Number.parseInt(t, 10);
    if (v < 1 || v > 12) return null;
    result.push(String(v));
  }
  return result.length > 0 ? [...new Set(result)] : null;
}

const CUSTOM: typeof DEFAULTS = { ...DEFAULTS, frequency: 'custom' };

function parseCron(cron: string): typeof DEFAULTS {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return CUSTOM;

  const [minF, hourF, domF, monF, dowF] = parts;

  const intervalMatch = minF.match(/^\*\/(\d+)$/);
  if (intervalMatch && hourF === '*' && domF === '*' && monF === '*' && dowF === '*') {
    const n = Number.parseInt(intervalMatch[1], 10);
    if (!INTERVAL_OPTIONS.includes(n as 5 | 10 | 15 | 30)) return CUSTOM;
    return { ...DEFAULTS, frequency: 'interval', interval: n };
  }

  if (!isStrictInt(minF)) return CUSTOM;
  const min = Number.parseInt(minF, 10);
  if (min < 0 || min > 59) return CUSTOM;

  if (hourF === '*' && domF === '*' && monF === '*' && dowF === '*') {
    return { ...DEFAULTS, frequency: 'hourly', minute: min };
  }

  if (!isStrictInt(hourF)) return CUSTOM;
  const hr = Number.parseInt(hourF, 10);
  if (hr < 0 || hr > 23) return CUSTOM;

  const parsedMonths = parseMonthField(monF);

  if (domF === '*' && dowF !== '*' && monF === '*') {
    const tokens = dowF.split(',');
    const allDays: string[] = [];
    let valid = true;
    for (const t of tokens) {
      const expanded = expandDowRange(t);
      if (!expanded) { valid = false; break; }
      allDays.push(...expanded);
    }
    if (valid && allDays.length > 0) {
      return { ...DEFAULTS, frequency: 'weekly', minute: min, hour: hr, daysOfWeek: [...new Set(allDays)] };
    }
    return CUSTOM;
  }

  if (isStrictInt(domF) && dowF === '*' && parsedMonths !== null) {
    const dom = Number.parseInt(domF, 10);
    if (dom >= 1 && dom <= 31) {
      return { ...DEFAULTS, frequency: 'monthly', minute: min, hour: hr, dayOfMonth: dom, months: parsedMonths };
    }
  }

  if (domF === '*' && monF === '*' && dowF === '*') {
    return { ...DEFAULTS, frequency: 'daily', minute: min, hour: hr };
  }

  return CUSTOM;
}

function CreateModal({ onClose, onCreated, editMode }: Readonly<{
  onClose: () => void;
  onCreated: () => void;
  editMode?: { name: string; cron: string; prompt: string; description: string; service_account: string; timeout_minutes: number; retries: number; auto_approve?: boolean; notification?: NotificationConfig; timezone?: string };
}>) {
  const isEdit = !!editMode;
  const parsed = editMode ? (editMode.cron ? parseCron(editMode.cron) : CUSTOM) : null;
  const [name, setName] = useState(editMode?.name || '');
  const [description, setDescription] = useState(editMode?.description || '');
  const [prompt, setPrompt] = useState(editMode?.prompt || '');
  const [frequency, setFrequency] = useState<Frequency>(parsed?.frequency ?? 'daily');
  const [schedMinute, setSchedMinute] = useState(parsed?.minute ?? 0);
  const [schedHour, setSchedHour] = useState(parsed?.hour ?? 9);
  const [hourText, setHourText] = useState(String(parsed?.hour ?? 9).padStart(2, '0'));
  const [minText, setMinText] = useState(String(parsed?.minute ?? 0).padStart(2, '0'));
  const onTimeInput = (setText: (s: string) => void, setter: (n: number) => void) => (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value.replace(/\D/g, '').slice(0, 2);
    setText(raw);
    setter(Number(raw) || 0);
  };
  const onTimeBlur = (max: number, setter: (n: number) => void, setText: (s: string) => void, text: string) => () => {
    const v = Math.max(0, Math.min(max, Number(text) || 0));
    setter(v);
    setText(String(v).padStart(2, '0'));
  };
  const [daysOfWeek, setDaysOfWeek] = useState<string[]>(parsed?.daysOfWeek ?? ['MON']);
  const [dayOfMonth, setDayOfMonth] = useState(parsed?.dayOfMonth ?? 1);
  const [months, setMonths] = useState<string[]>(parsed?.months ?? []);
  const [schedInterval, setSchedInterval] = useState(parsed?.interval ?? 30);
  const [timezone, setTimezone] = useState(editMode?.timezone || 'UTC');
  const [cron, setCron] = useState(editMode?.cron || '');
  const [sa, setSa] = useState(editMode?.service_account || '');
  const [accounts, setAccounts] = useState<string[]>([]);
  const [loadingAccounts, setLoadingAccounts] = useState(true);
  const [accountsError, setAccountsError] = useState('');
  const [creatingAccount, setCreatingAccount] = useState(false);
  const [timeoutMin, setTimeoutMin] = useState(editMode?.timeout_minutes ?? 30);
  const [retries, setRetries] = useState(editMode?.retries ?? 3);
  const [autoApprove, setAutoApprove] = useState(editMode?.auto_approve ?? false);
  const [consentAccepted, setConsentAccepted] = useState(isEdit);
  const needsApproval = !isEdit && (!consentAccepted || !autoApprove);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showNotifications, setShowNotifications] = useState(false);

  const editNotif = editMode?.notification;
  const editChannels = editNotif?.channels ?? [];
  const [notifySuccess, setNotifySuccess] = useState(editNotif?.on_success ?? true);
  const [notifyFailure, setNotifyFailure] = useState(editNotif?.on_failure ?? true);
  const [notifyTimeout, setNotifyTimeout] = useState(editNotif?.on_timeout ?? true);
  const [notifyApproval, setNotifyApproval] = useState(editNotif?.on_approval ?? false);

  const [emailEnabled, setEmailEnabled] = useState(editChannels.includes('email'));
  const [emailRecipients, setEmailRecipients] = useState(editNotif?.email_recipients ?? '');

  const [inAppEnabled, setInAppEnabled] = useState(editChannels.includes('in_app') || !isEdit);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let current = true;
    listServiceAccounts()
      .then(names => { if (current) setAccounts(names); })
      .catch(err => { if (current) setAccountsError(err instanceof Error ? err.message : 'Unable to load service accounts.'); })
      .finally(() => { if (current) setLoadingAccounts(false); });
    return () => { current = false; };
  }, []);

  const maxDay = maxDaysForMonths(months);
  const monthsTouched = useRef(false);

  useEffect(() => {
    if (monthsTouched.current && dayOfMonth > maxDay) setDayOfMonth(maxDay);
  }, [months, maxDay, dayOfMonth]);

  useEffect(() => {
    const built = buildCron(frequency, schedMinute, schedHour, daysOfWeek, dayOfMonth, schedInterval, months);
    if (built !== null) setCron(built);
  }, [frequency, schedMinute, schedHour, daysOfWeek, dayOfMonth, schedInterval, months]);

  const buildNotificationConfig = (): NotificationConfig => {
    const channels: string[] = [];
    if (emailEnabled) channels.push('email');
    if (inAppEnabled) channels.push('in_app');
    return {
      on_success: notifySuccess,
      on_failure: notifyFailure,
      on_timeout: notifyTimeout,
      on_approval: notifyApproval,
      channels,
      email_recipients: emailEnabled ? emailRecipients : undefined,
    };
  };

  const validationError = (): string | undefined => {
    if (!name || !prompt) return 'Name and prompt are required.';
    if (!cron && frequency !== 'custom') return 'Schedule is required.';
    if (schedHour < 0 || schedHour > 23) return 'Hour must be between 0 and 23.';
    if (schedMinute < 0 || schedMinute > 59) return 'Minute must be between 0 and 59.';
    if (frequency === 'weekly' && daysOfWeek.length === 0) return 'Select at least one day of the week.';
    if (!accounts.includes(sa)) return 'Select a registered service account.';
    if (retries < 1) return 'At least 1 retry is required.';
    if (needsApproval) return 'Both consent and auto-approve must be accepted to create a schedule.';
    return emailEnabled ? emailRecipientsError(emailRecipients) : undefined;
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    const invalidInput = validationError();
    if (invalidInput) { setError(invalidInput); return; }
    setBusy(true);
    setError('');
    try {
      const notification = buildNotificationConfig();
      const scheduleOpts = timezone !== 'UTC' ? { cron, timezone } : undefined;
      if (isEdit) {
        await updateWorkflow(name, {
          prompt: prompt || undefined,
          cron: cron || undefined,
          description,
          service_account: sa,
          timeout_minutes: timeoutMin,
          retries,
          notification,
          ...(scheduleOpts ? { schedule: scheduleOpts } : {}),
        });
      } else {
        await createWorkflow({
          name, prompt, cron, service_account: sa,
          description: description || undefined,
          timeout_minutes: timeoutMin, retries,
          notification,
          auto_approve: autoApprove,
          consent_accepted: consentAccepted,
          schedule: scheduleOpts,
        });
      }
      onCreated();
    } catch (err) {
      const fallbackError = isEdit ? 'Failed to update schedule' : 'Failed to create schedule';
      setError(err instanceof Error ? err.message : fallbackError);
    } finally {
      setBusy(false);
    }
  };

  const hasInvalidEmail = emailRecipients.split(',').some(e => e.trim() && !isValidEmail(e));
  const inputClass = "w-full px-3 py-2 rounded-lg border border-border bg-background text-foreground text-sm placeholder:text-muted-foreground/50 focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/40";
  const checkboxClass = "w-4 h-4 rounded border-border bg-background text-primary focus:ring-primary/40 accent-primary";

  if (creatingAccount) {
    const disclaimer = window.APP_DATA?.serviceAccountDisclaimer?.trim() ?? '';
    // With a disclaimer the dialog grows with the text, from the usual 32rem up to 48rem.
    const width = disclaimer
      ? 'w-fit min-w-[min(32rem,calc(100%_-_2rem))] max-w-[min(48rem,calc(100%_-_2rem))]'
      : 'w-[calc(100%_-_2rem)] max-w-lg';
    return (
      <dialog
        aria-label="Create service account"
        className={`fixed inset-0 m-auto max-h-[85vh] ${width} overflow-y-auto rounded-xl border border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-black/50 backdrop:backdrop-blur-sm`}
        ref={dialog => { if (dialog && !dialog.open) dialog.showModal(); }}
        onClose={() => setCreatingAccount(false)}
      >
        <ServiceAccountForm disclaimer={disclaimer} onCancel={() => setCreatingAccount(false)} onSaved={account => {
          setAccounts(current => current.includes(account) ? current : [...current, account].sort(compareCodeUnits));
          setSa(account);
          setAccountsError('');
          setCreatingAccount(false);
        }} />
      </dialog>
    );
  }

  return (
    <dialog
      aria-label={isEdit ? `Edit Schedule: ${editMode!.name}` : 'Create Schedule'}
      className="fixed inset-0 m-auto max-h-[85vh] w-[calc(100%_-_2rem)] max-w-lg overflow-hidden rounded-xl border border-border bg-card p-0 text-foreground shadow-2xl backdrop:bg-black/50 backdrop:backdrop-blur-sm"
      ref={dialog => { if (dialog && !dialog.open) dialog.showModal(); }}
      onClose={onClose}
    >
      <div className="flex flex-col max-h-[85vh]">
        <div className="px-6 py-4 border-b border-border shrink-0">
          <h2 className="text-base font-semibold text-foreground">{isEdit ? `Edit Schedule: ${editMode!.name}` : 'Create Schedule'}</h2>
          <p className="text-xs text-muted-foreground mt-0.5">{isEdit ? 'Update the schedule, prompt, or notification settings.' : 'Schedule your agent to run on a recurring schedule. You can also create schedules via chat.'}</p>
        </div>

        <form onSubmit={submit} className="flex flex-col flex-1 min-h-0">
          <div className="px-6 py-4 space-y-4 overflow-y-auto flex-1">
            {error && (
              <div className="p-2.5 rounded-lg bg-destructive/10 border border-destructive/20 text-destructive text-sm">{error}</div>
            )}

            <div>
              <label htmlFor="wf-name" className="block text-sm font-medium text-foreground mb-1.5">Schedule Name <span className="text-destructive">*</span></label>
              <input id="wf-name" name="name" value={name} onChange={(e) => setName(e.target.value)} placeholder="weekly-sales-report" disabled={isEdit} className={cn(inputClass, isEdit && 'opacity-50 cursor-not-allowed')} />
            </div>

            <div>
              <label htmlFor="wf-prompt" className="block text-sm font-medium text-foreground mb-1.5">Prompt <span className="text-destructive">*</span></label>
              <textarea id="wf-prompt" name="prompt" value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Analyze last week's intake data and summarize trends." rows={3} className={`${inputClass} resize-none`} />
            </div>

            <div className="space-y-3">
              <label htmlFor="wf-freq" className="block text-sm font-medium text-foreground">Frequency <span className="text-destructive">*</span></label>

              <div className="flex gap-2">
                <select id="wf-freq" value={frequency} onChange={(e) => setFrequency(e.target.value as Frequency)} disabled={frequency === 'custom'} className={cn(inputClass, frequency === 'custom' && 'opacity-50 cursor-not-allowed')}>
                  {(Object.keys(FREQUENCY_LABELS) as Frequency[]).filter(f => f !== 'custom' || frequency === 'custom').map(f => (
                    <option key={f} value={f}>{FREQUENCY_LABELS[f]}</option>
                  ))}
                </select>
              </div>

              {frequency === 'interval' && (
                <div>
                  <label htmlFor="wf-interval" className="block text-xs text-muted-foreground mb-1">Run every</label>
                  <select id="wf-interval" value={schedInterval} onChange={(e) => setSchedInterval(Number(e.target.value))} className={inputClass}>
                    {INTERVAL_OPTIONS.map(n => <option key={n} value={n}>{n} minutes</option>)}
                  </select>
                </div>
              )}

              {(frequency === 'hourly') && (
                <div>
                  <label htmlFor="wf-min" className="block text-xs text-muted-foreground mb-1">At minute (0–59)</label>
                  <input id="wf-min" type="text" inputMode="numeric" maxLength={2} value={minText} onChange={onTimeInput(setMinText, setSchedMinute)} onBlur={onTimeBlur(59, setSchedMinute, setMinText, minText)} className={inputClass} />
                </div>
              )}

              {(frequency === 'daily' || frequency === 'weekly' || frequency === 'monthly') && (
                <div className="flex gap-2">
                  <div className="flex-1">
                    <label htmlFor="wf-hour" className="block text-xs text-muted-foreground mb-1">Hour (0–23)</label>
                    <input id="wf-hour" type="text" inputMode="numeric" maxLength={2} value={hourText} onChange={onTimeInput(setHourText, setSchedHour)} onBlur={onTimeBlur(23, setSchedHour, setHourText, hourText)} className={inputClass} />
                  </div>
                  <div className="flex-1">
                    <label htmlFor="wf-min2" className="block text-xs text-muted-foreground mb-1">Minute</label>
                    <input id="wf-min2" type="text" inputMode="numeric" maxLength={2} value={minText} onChange={onTimeInput(setMinText, setSchedMinute)} onBlur={onTimeBlur(59, setSchedMinute, setMinText, minText)} className={inputClass} />
                  </div>
                </div>
              )}

              {frequency === 'weekly' && (
                <div>
                  <span id="wf-dow-label" className="block text-xs text-muted-foreground mb-1.5">Days of week</span>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby="wf-dow-label">
                    {DAYS_OF_WEEK.map(d => {
                      const selected = daysOfWeek.includes(d.value);
                      return (
                        <button
                          key={d.value}
                          type="button"
                          aria-pressed={selected}
                          onClick={() => setDaysOfWeek(prev => selected ? prev.filter(v => v !== d.value) : [...prev, d.value])}
                          className={cn(
                            'px-2.5 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer',
                            selected ? 'bg-primary text-primary-foreground' : 'bg-secondary/60 text-muted-foreground hover:bg-secondary',
                          )}
                        >
                          {d.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {frequency === 'monthly' && (
                <>
                  <div>
                    <label htmlFor="wf-dom" className="block text-xs text-muted-foreground mb-1">Day of month</label>
                    <select id="wf-dom" value={dayOfMonth} onChange={(e) => setDayOfMonth(Number(e.target.value))} className={inputClass}>
                      {Array.from({ length: maxDay }, (_, i) => <option key={i + 1} value={i + 1}>{i + 1}</option>)}
                    </select>
                  </div>
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      <span id="wf-mon-label" className="text-xs text-muted-foreground">Months</span>
                      <div className="flex gap-1">
                        {MONTH_PRESETS.map(p => (
                          <button
                            key={p.label}
                            type="button"
                            onClick={() => { monthsTouched.current = true; setMonths(p.months); }}
                            className={cn(
                              'px-1.5 py-0.5 rounded text-[10px] transition-colors cursor-pointer',
                              JSON.stringify(months.slice().sort()) === JSON.stringify(p.months.slice().sort())
                                ? 'bg-primary text-primary-foreground'
                                : 'bg-secondary/40 text-muted-foreground hover:bg-secondary',
                            )}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-1" role="group" aria-labelledby="wf-mon-label">
                      {MONTHS.map(m => {
                        const selected = months.includes(m.value);
                        const isAll = months.length === 0;
                        return (
                          <button
                            key={m.value}
                            type="button"
                            aria-pressed={isAll || selected}
                            onClick={() => { monthsTouched.current = true; setMonths(prev => {
                              if (prev.length === 0) return [m.value];
                              if (selected) {
                                const next = prev.filter(v => v !== m.value);
                                return next.length === 0 ? [] : next;
                              }
                              const next = [...prev, m.value];
                              return next.length === 12 ? [] : next;
                            }); }}
                            className={cn(
                              'px-2 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer',
                              (isAll || selected) ? 'bg-primary text-primary-foreground' : 'bg-secondary/60 text-muted-foreground hover:bg-secondary',
                            )}
                          >
                            {m.label}
                          </button>
                        );
                      })}
                    </div>
                    {months.length === 0 && <p className="text-[10px] text-muted-foreground mt-1">All months selected. Click a month to restrict.</p>}
                  </div>
                </>
              )}

              {frequency === 'custom' && (
                <p className="text-xs text-muted-foreground bg-secondary/40 rounded-md p-2">
                  This schedule uses a cron expression that cannot be edited with the visual builder. To change the schedule, delete and recreate it.
                </p>
              )}

              <div>
                <label htmlFor="wf-tz" className="block text-xs text-muted-foreground mb-1">Timezone</label>
                <select id="wf-tz" value={timezone} onChange={(e) => setTimezone(e.target.value)} disabled={isEdit} className={inputClass}>
                  {(TIMEZONES.includes(timezone) ? TIMEZONES : [timezone, ...TIMEZONES]).map(tz => <option key={tz} value={tz}>{tz}</option>)}
                </select>
                {isEdit && <p className="text-[11px] text-muted-foreground mt-0.5">Timezone cannot be changed after creation.</p>}
              </div>


              {cron && (
                <p className="text-xs text-muted-foreground">
                  Cron: <code className="bg-secondary/60 px-1 py-0.5 rounded text-[11px] font-mono">{cron}</code>
                </p>
              )}
            </div>

            <div>
              <label htmlFor="wf-description" className="block text-sm font-medium text-foreground mb-1.5">Description</label>
              <input id="wf-description" name="description" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Weekly sales data analysis and trend summary" className={inputClass} />
            </div>

            <div>
              <label htmlFor="wf-sa" className="block text-sm font-medium text-foreground mb-1.5">Service Account <span className="text-destructive">*</span></label>
              <div className="flex items-center gap-2">
                <select id="wf-sa" value={accounts.includes(sa) ? sa : ''} onChange={(e) => setSa(e.target.value)} disabled={loadingAccounts} className={inputClass}>
                  <option value="">{loadingAccounts ? 'Loading accounts…' : 'Select a service account'}</option>
                  {accounts.map(account => <option key={account} value={account}>{account}</option>)}
                </select>
                {isPrivilegedUser() && <Button type="button" variant="secondary" onClick={() => setCreatingAccount(true)} isDisabled={loadingAccounts}>Create new</Button>}
              </div>
              {accountsError && <p role="alert" className="mt-1 text-xs text-destructive">{accountsError}</p>}
              {!loadingAccounts && !accountsError && accounts.length === 0 && <p className="mt-1 text-xs text-muted-foreground">Create a service account to use with this schedule.</p>}
            </div>

            {/* Consent & Auto-Approve */}
            {!isEdit && (
              <div className="space-y-3 rounded-lg border border-border/50 p-3">
                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={consentAccepted}
                    onChange={(e) => setConsentAccepted(e.target.checked)}
                    required
                    aria-required="true"
                    aria-labelledby="wf-consent-label"
                    aria-describedby="wf-consent-description"
                    className={checkboxClass + ' mt-0.5'}
                  />
                  <div>
                    <span id="wf-consent-label" className="text-sm font-medium text-foreground">
                      I accept responsibility for automated execution by the Service Account <span className="text-destructive">*</span>
                    </span>
                    <p id="wf-consent-description" className="text-[11px] text-muted-foreground mt-0.5">
                      This workflow will run automatically on the defined schedule using the
                      Service Account (SA) identity. I understand that the SA will execute agent
                      actions, invoke tools, and access resources on my behalf without manual
                      approval for each run.
                    </p>
                  </div>
                </label>

                <label className="flex items-start gap-3 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoApprove}
                    onChange={(e) => setAutoApprove(e.target.checked)}
                    disabled={!consentAccepted}
                    required
                    aria-required="true"
                    aria-labelledby="wf-auto-approve-label"
                    aria-describedby="wf-auto-approve-description"
                    className={checkboxClass + ' mt-0.5'}
                  />
                  <div>
                    <span id="wf-auto-approve-label" className={cn('text-sm font-medium', consentAccepted ? 'text-foreground' : 'text-muted-foreground')}>
                      Auto-approve tool calls (headless mode)
                    </span>
                    <p id="wf-auto-approve-description" className="text-[11px] text-muted-foreground mt-0.5">
                      When enabled, all HITL (human-in-the-loop) tool approval interrupts will be
                      automatically approved during workflow execution. Only enable this if you trust
                      all configured tools.
                    </p>
                  </div>
                </label>
              </div>
            )}

            {/* Advanced Settings */}
            <div className="border border-border/50 rounded-lg overflow-hidden">
              <button type="button" onClick={() => setShowAdvanced(!showAdvanced)}
                className="w-full px-3 py-2 flex items-center justify-between text-sm font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
                <span>Advanced Settings</span>
                {showAdvanced ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </button>
              {showAdvanced && (
                <div className="px-3 pb-3 space-y-3 border-t border-border/50">
                  <div className="grid grid-cols-2 gap-3 mt-3">
                    <div>
                      <label htmlFor="wf-timeout" className="block text-xs font-medium text-foreground mb-1">Timeout (minutes)</label>
                      <input id="wf-timeout" name="timeout_minutes" type="number" value={timeoutMin} onChange={(e) => setTimeoutMin(parseNumber(e.target.value, 30))} min={1} max={120} className={inputClass} />
                    </div>
                    <div>
                      <label htmlFor="wf-retries" className="block text-xs font-medium text-foreground mb-1">Retries</label>
                      <input id="wf-retries" name="retries" type="number" value={retries} onChange={(e) => setRetries(parseNumber(e.target.value, 3))} min={1} max={10} className={inputClass} />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Notification Settings */}
            <div className="border border-border/50 rounded-lg overflow-hidden">
              <button type="button" onClick={() => setShowNotifications(!showNotifications)}
                className="w-full px-3 py-2 flex items-center justify-between text-sm font-medium text-muted-foreground hover:text-foreground transition-colors cursor-pointer">
                <span>Notifications</span>
                {showNotifications ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
              </button>
              {showNotifications && (
                <div className="px-3 pb-3 space-y-4 border-t border-border/50 mt-0">
                  <div className="mt-3">
                    <span className="block text-xs font-medium text-foreground mb-2">Notify on</span>
                    <div className="grid grid-cols-2 gap-2">
                      <label className="flex items-center gap-2 text-xs text-foreground/80 cursor-pointer">
                        <input type="checkbox" checked={notifySuccess} onChange={(e) => setNotifySuccess(e.target.checked)} className={checkboxClass} /> Success
                      </label>
                      <label className="flex items-center gap-2 text-xs text-foreground/80 cursor-pointer">
                        <input type="checkbox" checked={notifyFailure} onChange={(e) => setNotifyFailure(e.target.checked)} className={checkboxClass} /> Failure
                      </label>
                      <label className="flex items-center gap-2 text-xs text-foreground/80 cursor-pointer">
                        <input type="checkbox" checked={notifyTimeout} onChange={(e) => setNotifyTimeout(e.target.checked)} className={checkboxClass} /> Timeout
                      </label>
                      <label className="flex items-center gap-2 text-xs text-foreground/80 cursor-pointer">
                        <input type="checkbox" checked={notifyApproval} onChange={(e) => setNotifyApproval(e.target.checked)} className={checkboxClass} /> Approval needed
                      </label>
                    </div>
                  </div>

                  <div className="space-y-3">
                    <span className="block text-xs font-medium text-foreground">Channels</span>

                    <div className="rounded-lg border border-border/40 p-2.5">
                      <label className="flex items-center gap-2 text-xs font-medium text-foreground cursor-pointer">
                        <input type="checkbox" checked={inAppEnabled} onChange={(e) => setInAppEnabled(e.target.checked)} className={checkboxClass} /> In-App Notifications
                      </label>
                      <p className="text-[11px] text-muted-foreground mt-1 ml-6">Shown in the notification bell inside the UI</p>
                    </div>

                    <div className="rounded-lg border border-border/40 p-2.5 space-y-2">
                      <label className="flex items-center gap-2 text-xs font-medium text-foreground cursor-pointer">
                        <input type="checkbox" checked={emailEnabled} onChange={(e) => setEmailEnabled(e.target.checked)} className={checkboxClass} /> Email
                      </label>
                      {emailEnabled && (
                        <div className="ml-6 space-y-2 mt-1">
                          <div>
                            <label htmlFor="wf-email-to" className="block text-[11px] text-muted-foreground mb-0.5">Recipients (comma-separated) <span className="text-destructive">*</span></label>
                            <input id="wf-email-to" value={emailRecipients} onChange={(e) => setEmailRecipients(e.target.value)} placeholder="team@acme.com, lead@acme.com" required aria-required="true" className={`${inputClass} text-xs ${hasInvalidEmail ? 'border-destructive' : ''}`} />
                            {hasInvalidEmail && (
                              <p className="text-[10px] text-destructive mt-0.5">One or more email addresses are invalid</p>
                            )}
                          </div>
                        </div>
                      )}
                    </div>

                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="px-6 py-3 border-t border-border flex justify-end gap-2 bg-secondary/20 shrink-0">
            <button type="button" onClick={onClose} className="px-3.5 py-1.5 rounded-lg text-sm text-muted-foreground hover:text-foreground hover:bg-secondary/50 transition-colors cursor-pointer">Cancel</button>
            <button type="submit" disabled={busy || !accounts.includes(sa) || needsApproval} className="px-3.5 py-1.5 rounded-lg bg-primary text-primary-foreground text-sm font-medium hover:bg-primary/90 transition-colors disabled:opacity-50 cursor-pointer" title={needsApproval ? 'Accept both consent and auto-approve to create a schedule' : undefined}>
              {submitLabel(busy, isEdit)}
            </button>
          </div>
        </form>
      </div>
    </dialog>
  );
}
