import type { McpOAuthConnection } from '../../src/frontend/services/mcp-oauth-api';

/**
 * A real `GET /mcp/oauth/connections` response, recorded from a running
 * template-agent. Not hand-written.
 *
 * ## Why recorded rather than invented
 *
 * Hand-written fixtures drift from the API and nothing notices. This suite
 * has already been bitten twice by exactly that:
 *
 * - a fixture supplied an `auth_mode: 'sso'` row, and eight tests claimed
 *   coverage of "all three auth types" on the strength of it. The endpoint
 *   filters to `{oauth, dcr}` (`mcp_oauth_handlers.py`), so that row is
 *   unreachable in production.
 * - fixtures omitted `description`, which `mcp-oauth-api.ts` declares
 *   required and the real agent always sends.
 *
 * Both were invisible because the fixture was the only source of truth on
 * this side.
 *
 * ## How this stays honest
 *
 * Three links, and the first two run in CI:
 *
 * 1. `template-agent/tests/integration/mcp/test_connections_route.py` pins
 *    the envelope, the five row keys, their types, and the `{oauth, dcr}`
 *    filter — over real HTTP, against real Postgres and Redis. That is the
 *    producer contract and it runs in the agent's CI job.
 * 2. `expectMatchesAgentContract()` below asserts this recording still has
 *    the shape that test pins. It runs in the UI's CI with no agent needed,
 *    so a drift between the two sides fails here.
 * 3. The optional live suite (`e2e-live/`) replays the real call when a
 *    developer has an agent running, which is how this payload was captured
 *    in the first place.
 *
 * Re-record with an agent on :5099:
 *
 *     curl -s http://127.0.0.1:5099/mcp/oauth/connections | python3 -m json.tool
 */

/** Captured 2026-12-15 from `run_mcp_api_server.py` on the committed fixture config. */
export const RECORDED_CONNECTIONS: readonly McpOAuthConnection[] = [
  {
    mcp_name: 'live-dcr-mcp',
    auth_mode: 'dcr',
    description: 'DCR service for the live e2e suite',
    display_name: 'Live DCR Service',
    connected: false,
  },
  {
    mcp_name: 'live-oauth-mcp',
    auth_mode: 'oauth',
    description: 'OAuth service for the live e2e suite',
    display_name: 'Live OAuth Service',
    connected: false,
  },
] as const;

/**
 * The exact key set `test_connections_route.py::_REQUIRED_ROW_KEYS` pins
 * agent-side. Keep the two in step; a key added there is additive and safe,
 * a key removed or renamed is a breaking change for the UI.
 */
export const AGENT_CONTRACT_KEYS = [
  'mcp_name',
  'auth_mode',
  'connected',
  'display_name',
  'description',
] as const;

/**
 * Assert a payload matches what the agent-side contract test guarantees.
 *
 * Runs against the recording in CI, and against a live agent's response in
 * the optional live suite, so both paths are checked by the same rules.
 */
export function expectMatchesAgentContract(
  rows: readonly unknown[],
  expect: (actual: unknown) => { toBe: (v: unknown) => void; toContain: (v: unknown) => void },
): void {
  for (const row of rows) {
    const record = row as Record<string, unknown>;
    for (const key of AGENT_CONTRACT_KEYS) {
      expect(key in record).toBe(true);
    }
    expect(typeof record.mcp_name).toBe('string');
    expect(typeof record.display_name).toBe('string');
    expect(typeof record.description).toBe('string');
    expect(typeof record.connected).toBe('boolean');
    // The endpoint filters to interactive modes only; `sso` never appears.
    expect(['oauth', 'dcr']).toContain(record.auth_mode);
  }
}

/** The recording with `connected` flipped, for the authorized-state tests. */
export function recordedConnections(connected: boolean): McpOAuthConnection[] {
  return RECORDED_CONNECTIONS.map((row) => ({ ...row, connected }));
}
