import { useState } from 'react';
import { buildAppPath } from '../../../lib/app-paths';
import { useEvalDashboard, type McpAuthRequired } from '../../../hooks/useEvalDashboard';
import { useDatasetPresence } from '../../../hooks/useDatasetPresence';
import type { EvalRow } from './eval-types';
import { EvalControls } from './EvalControls';
import { EvalStatusBar } from './EvalStatusBar';
import { MetricTrendsSection } from './MetricTrendsSection';
import { EvalRunsTable } from './EvalRunsTable';
import { FullReportModal } from './FullReportModal';
import { isLiveEvalRun } from './eval-utils';

/** Validates that a connect URL is a safe relative path without traversal sequences. */
function isSafeConnectUrl(url: string): boolean {
  return /^\/[a-zA-Z0-9/_-]+$/.test(url) && !url.includes('..');
}

/** Opens an authorization popup only if the URL uses the HTTPS protocol. */
function safeOpenAuthorize(url: string, target: string, features: string): void {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return;
    window.open(url, target, `${features},noopener`);
  } catch { /* invalid URL — ignore */ }
}

/** User-friendly messages for common HTTP errors from the MCP connect endpoint (0 = fallback). */
const CONNECT_ERROR_MESSAGES: Record<number, string> = {
  401: 'Authentication required — check your session and try again.',
  403: 'Access denied — you may not have permission to connect this service.',
  404: 'Connect endpoint not found — check the MCP server URL in config.',
  429: 'Too many requests — wait a moment and try again.',
  502: 'Could not reach the MCP server — it may be down or misconfigured.',
  503: 'MCP server unavailable — try again shortly.',
  0:   'Network error — check your connection.',
};

/**
 * Calls the MCP connect endpoint for a server and opens the authorization popup on success.
 * Resolves to null when the popup was opened, otherwise to a user-facing error message.
 */
async function connectMcpServer(server: McpAuthRequired): Promise<string | null> {
  let r: Response;
  try {
    r = await fetch(buildAppPath(`/api/proxy/agent${server.connect_url}`), { method: 'POST', credentials: 'same-origin' });
  } catch {
    return 'Network error — could not reach the server.';
  }
  try {
    const b = await r.json() as { authorize_url?: string; detail?: string; error?: string };
    if (b.authorize_url) {
      safeOpenAuthorize(b.authorize_url, `mcp-connect-${server.name}`, 'width=600,height=700');
      return null;
    }
  } catch { /* ignore parse error, fall through to status-based message */ }
  return CONNECT_ERROR_MESSAGES[r.status] ?? CONNECT_ERROR_MESSAGES[0];
}

/** Main eval settings view composing controls, status bar, trend charts, run history, and the full report modal. */
export function EvalDashboard() {
  const {
    evalState,
    isRunning,
    result,
    history,
    trends,
    triggerState,
    triggeredAt,
    isCached,
    hasTriggered,
    trigger,
    authRequired,
    clearAuthRequired,
  } = useEvalDashboard();
  const { hasCases } = useDatasetPresence();

  const [forceMode, setForceMode] = useState(false);
  const [reportData, setReportData] = useState<EvalRow | null>(null);
  const [connectErrors, setConnectErrors] = useState<Record<string, string>>({});

  /** Validates the server's connect URL, then starts the MCP connect flow and records any error for display. */
  function handleAuthenticate(server: McpAuthRequired) {
    setConnectErrors((e) => ({ ...e, [server.name]: '' }));
    if (!isSafeConnectUrl(server.connect_url)) {
      setConnectErrors((e) => ({ ...e, [server.name]: 'Invalid connect URL from server.' }));
      return;
    }
    void connectMcpServer(server).then((msg) => {
      if (msg !== null) setConnectErrors((e) => ({ ...e, [server.name]: msg }));
    });
  }

  const hasResult = result != null;
  const hasHistory = (history?.runs?.length ?? 0) > 0;

  return (
    <div className="space-y-5">
      <EvalControls
        onTrigger={trigger}
        isRunning={isRunning}
        triggerState={triggerState}
        forceMode={forceMode}
        onForceModeChange={setForceMode}
        hasDataset={hasCases}
      />

      {authRequired.length > 0 && (
        <div className="rounded-md border border-yellow-300 bg-yellow-50 p-3 space-y-2">
          <p className="text-sm font-medium text-yellow-800">
            Authentication required to run eval:
          </p>
          <div className="flex flex-col gap-2">
            {authRequired.map((server) => (
              <div key={server.name} className="flex flex-col gap-1">
                <button
                  type="button"
                  className="w-fit rounded bg-blue-600 px-3 py-1.5 text-sm text-white hover:bg-blue-700"
                  onClick={() => handleAuthenticate(server)}
                >
                  Authenticate {server.name.charAt(0).toUpperCase() + server.name.slice(1)}
                </button>
                {connectErrors[server.name] && (
                  <p className="text-xs text-red-600">{connectErrors[server.name]}</p>
                )}
              </div>
            ))}
          </div>
          <p className="text-xs text-yellow-700">
            After authenticating, click Evaluate again.{' '}
            <button type="button" className="underline" onClick={clearAuthRequired}>Dismiss</button>
          </p>
        </div>
      )}

      <EvalStatusBar
        status={
          isLiveEvalRun({ evalStatus: evalState.status, triggerStatus: triggerState.status })
          || (hasTriggered && evalState.status === 'unknown' && triggerState.status !== 'error')
            ? 'in_progress'
            : evalState.status
        }
        score={evalState.score}
        pass={evalState.pass}
        fail={evalState.fail}
        error={evalState.error}
        triggeredAt={triggeredAt}
        isCached={isCached}
      />

      {trends && <MetricTrendsSection data={trends} />}

      {hasHistory && history && (
        <EvalRunsTable
          runs={history.runs}
          onViewReport={setReportData}
        />
      )}

      {!hasResult && !isRunning && !hasHistory &&
        evalState.status !== 'no_dataset' &&
        evalState.status !== 'error' &&
        evalState.status !== 'failed' && (
        <div className="rounded-lg border border-border bg-card px-4 py-8 text-center">
          <p className="text-sm text-muted-foreground">
            No evaluation history yet. Run your first eval to see results and trends.
          </p>
        </div>
      )}

      {reportData && (
        <FullReportModal
          result={reportData}
          prevScore={null}
          onClose={() => setReportData(null)}
        />
      )}
    </div>
  );
}
