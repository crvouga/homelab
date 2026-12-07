import { record } from '../config';
import type { Check, Runner } from '../types';
import { publicHubUrl } from './beszel';
import { secretVia } from '../fleet-config';
import { blockedBySecretsLogin, type SecretsFault } from '../secrets-blocked';

/** Shared Beszel hub helpers. The hub runs only on the manager; see
 * manager-hub.ts. Workers never host it.
 */
/** The Compose container of the dashboard's Cloudflare connector. */
export const CONNECTOR_CONTAINER = 'personal-beszel-cloudflared-1';

/** What the manager knows when it judges the public dashboard. */
export interface PublicEndpointSituation {
  /** A token was read, or one an earlier run wrote is in its file: the
   * playbook starts the connector. */
  connectorDeclared: boolean;
  /** A run nobody watches: an endpoint that is down fails it. */
  scheduled: boolean;
  /** Why no token could be read, when the secrets provider is the cause. */
  fault?: SecretsFault | null;
}

const CONNECTOR_REMEDY = `Inspect the cloudflared service of the personal-beszel Compose project on the manager (docker compose -p personal-beszel --profile public-endpoint ps and logs cloudflared) and the tunnel's connector in Cloudflare, then run converge. The private dashboard is unaffected.`;

/** beszel:public-endpoint, from the manager. It measures the result and
 * never the credential: the connector container runs, and the public URL
 * does not answer with a Cloudflare tunnel error (HTTP 530 with error 1033,
 * or any other 5xx or no answer from the edge). Read-only. The route can
 * take a few seconds to register after a start, so an answer is tried a
 * bounded number of times.
 */
export async function publicEndpointCheck(
  run: Runner,
  situation: PublicEndpointSituation,
  pause: () => Promise<void> = () =>
    new Promise((done) => setTimeout(done, 5_000))
): Promise<Check> {
  if (!situation.connectorDeclared) return noConnector(situation);
  let seen = { running: false, code: 0 };
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0) await pause();
    seen = await lookAtConnector(run);
    if (seen.running && seen.code > 0 && seen.code < 500) break;
  }
  return judgeConnector(seen);
}

/** Nothing to start the connector from. An unattended run fails, so the
 * schedule's own report says the public URL is offline. */
function noConnector(situation: PublicEndpointSituation): Check {
  const status = situation.scheduled ? 'fail' : 'warn';
  if (situation.fault)
    return blockedBySecretsLogin(ENDPOINT, status, situation.fault);
  return {
    id: ENDPOINT,
    status,
    summary: 'BESZEL_TUNNEL_CREDENTIAL_UNAVAILABLE',
    remedy: {
      action: `Create the Cloudflare tunnel and store its token in the fleet's secrets, then log the manager's Vault session in with read access to secret/beszel/tunnel and rerun converge. The private dashboard is unaffected; ${publicHubUrl()} stays offline until then.`,
    },
  };
}

const ENDPOINT = 'beszel:public-endpoint';

async function lookAtConnector(
  run: Runner
): Promise<{ running: boolean; code: number }> {
  const container = await run(
    [
      'docker',
      'ps',
      '--filter',
      `name=${CONNECTOR_CONTAINER}`,
      '--filter',
      'status=running',
      '--format',
      '{{.Names}}',
    ],
    { timeoutMs: 20_000 }
  );
  const answer = await run(
    [
      'curl',
      '-sS',
      '-o',
      '/dev/null',
      '-w',
      '%{http_code}',
      '--max-time',
      '10',
      `${publicHubUrl()}/api/health`,
    ],
    { timeoutMs: 15_000 }
  );
  return {
    running: container.ok && container.stdout.trim() === CONNECTOR_CONTAINER,
    code: answer.ok ? Number(answer.stdout.trim()) || 0 : 0,
  };
}

function judgeConnector({
  running,
  code,
}: {
  running: boolean;
  code: number;
}): Check {
  if (!running)
    return {
      id: ENDPOINT,
      status: 'fail',
      summary: 'BESZEL_CONNECTOR_NOT_RUNNING',
      remedy: {
        action: `The Cloudflare connector container is not running, so ${publicHubUrl()} is offline. ${CONNECTOR_REMEDY}`,
      },
    };
  if (code === 0 || code >= 500)
    return {
      id: ENDPOINT,
      status: 'fail',
      summary: 'BESZEL_PUBLIC_ENDPOINT_OFFLINE',
      remedy: {
        action: `${publicHubUrl()} answered ${code === 0 ? 'nothing' : `HTTP ${code}`} although the connector runs (a Cloudflare 530 with error 1033 means the tunnel has no connector attached). ${CONNECTOR_REMEDY}`,
      },
    };
  return {
    id: ENDPOINT,
    status: 'pass',
    summary: `The Cloudflare connector runs and ${publicHubUrl()} answers (HTTP ${code}).`,
  };
}

/** The dashboard connector token from this fleet's secrets provider. Null
 * when it is unavailable. Never printed, logged or placed in argv.
 */
export function tunnelToken(run: Runner): Promise<string | null> {
  return secretVia(run)('monitoring-tunnel-token');
}
export function failure(code: string, action: string): Check[] {
  return [
    { id: 'beszel:hub', status: 'fail', summary: code, remedy: { action } },
  ];
}

export function inspectRoute(
  output: string,
  hub: string,
  target = { port: '8443', proxy: 'http://127.0.0.1:8090' }
): boolean | Check[] {
  let configured = false;
  try {
    const value: unknown = JSON.parse(output);
    if (!record(value)) throw new Error();
    if (publicOrConflictingTcp(value, hub, target.port))
      return failure(
        'BESZEL_PRIVATE_ROUTE_CONFLICT',
        'Existing Funnel/public or TCP routing conflicts with private Beszel access. Review the source-owned route; do not reset Serve.'
      );
    const web = value['Web'];
    if (record(web)) {
      const entry = web[new URL(hub).hostname + ':' + target.port];
      if (entry !== undefined) {
        if (!expectedHandler(entry, target.proxy))
          return failure(
            'BESZEL_PRIVATE_ROUTE_CONFLICT',
            'Port 8443 is owned by a different Tailscale Serve handler. Review a source-controlled route migration; do not reset Serve.'
          );
        configured = true;
      }
    }
  } catch {
    return failure(
      'BESZEL_PRIVATE_ROUTE_UNVERIFIED',
      'Review Tailscale Serve status without exposing raw configuration.'
    );
  }
  return configured;
}

function publicOrConflictingTcp(
  value: Record<string, unknown>,
  hub: string,
  port: string
): boolean {
  const funnel = value['AllowFunnel'];
  if (record(funnel) && funnel[new URL(hub).hostname + ':' + port] === true)
    return true;
  const tcp = value['TCP'];
  if (!record(tcp) || tcp[port] === undefined) return false;
  return !record(tcp[port]) || tcp[port]['HTTPS'] !== true;
}

function expectedHandler(entry: unknown, proxy: string): boolean {
  return (
    record(entry) &&
    record(entry['Handlers']) &&
    record(entry['Handlers']['/']) &&
    entry['Handlers']['/']['Proxy'] === proxy
  );
}
