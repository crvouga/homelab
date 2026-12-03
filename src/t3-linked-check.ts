import { sshArgs } from './ssh';
import { record } from './config';
import { discoverTailnet } from './tailscale';
import { T3_WATCHDOG_LOG } from './platform/t3-service';
import policy from '../ansible/ubuntu/policy.json';
import type { Check, FleetNode, Runner } from './types';

/** Correlate a live SSH-verified server identity with the native manager's authenticated link. */
export async function verifyT3Linked(
  node: FleetNode,
  run: Runner,
  options: {
    now?: () => number;
    /** After this sync restarted the node's T3, give its link time to reconnect. */
    reconnectMs?: number;
    pause?: () => Promise<void>;
  } = {}
): Promise<Check> {
  const now = options.now ?? Date.now;
  const deadline = now() + (options.reconnectMs ?? 0);
  let once = await linkedOnce(node, run, now());
  while (once.check.status === 'fail' && now() < deadline) {
    await (
      options.pause ?? (() => new Promise((done) => setTimeout(done, 10_000)))
    )();
    once = await linkedOnce(node, run, now());
  }
  return once.check.status === 'fail'
    ? explained(node, run, once, now())
    : once.check;
}

/** What `linkedOnce` measured: the check, and whether the manager's T3 holds
 * a link to the environment that is not reachable. A link that does not
 * exist is a missing pairing, not an unreachable worker. */
interface Linked {
  check: Check;
  listedUnreachable: boolean;
}

/** A worker enrolled with one T3 environment that now runs another lost
 * its identity (a reset data directory, a reinstall): the old link cannot
 * reach it, and a new pairing is the remedy, not a reconnect.
 */
async function explained(
  node: FleetNode,
  run: Runner,
  { check, listedUnreachable }: Linked,
  now: number
): Promise<Check> {
  const observed = node.t3EnvironmentId
    ? await observedIdentity(node, run).catch(() => undefined)
    : undefined;
  if (!(observed && observed !== node.t3EnvironmentId))
    return listedUnreachable ? withCause(node, run, check, now) : check;
  return {
    ...check,
    summary: 'T3_ENVIRONMENT_IDENTITY_CHANGED',
    remedy: {
      action:
        'This worker now runs a different T3 environment than the one enrolled in the roster, so the manager’s link cannot reach it. Find out why its T3 data was replaced before anything else; then pair the new environment through T3 Connections and enroll it again. Fleet never copies or rewrites a T3 identity.',
    },
  };
}

async function linkedOnce(
  node: FleetNode,
  run: Runner,
  now: number
): Promise<Linked> {
  const unavailable: Check = {
    id: 't3:paired-access',
    status: 'fail',
    summary: 'MANAGER_T3_LINK_UNVERIFIED',
    remedy: {
      action:
        'For first pairing, enable t3.pairOnEnrollment in fleet.json and sync, or link this exact worker in T3 Connections. Existing pairing identities are preserved; passwords and pairing tokens are never copied by Fleet.',
    },
  };
  const missing = { check: unavailable, listedUnreachable: false };
  try {
    const identity =
      node.t3EnvironmentId ?? (await observedIdentity(node, run));
    if (!identity) return missing;
    const result = await run(['t3', 'environment', 'list', '--json'], {
      timeoutMs: 30_000,
    });
    const links: unknown = JSON.parse(result.stdout);
    if (!result.ok || !Array.isArray(links)) return missing;
    const check = linkedEvidence(links, identity, unavailable, now);
    const link = links.find(
      (value) => record(value) && value['environmentId'] === identity
    );
    return {
      check,
      listedUnreachable:
        check.status === 'fail' &&
        record(link) &&
        link['status'] !== 'reachable',
    };
  } catch {
    return missing;
  }
}

function linkedEvidence(
  links: unknown[],
  environmentId: string,
  unavailable: Check,
  now: number
): Check {
  const link = links.find(
    (value) => record(value) && value['environmentId'] === environmentId
  );
  if (
    !record(link) ||
    link['status'] !== 'reachable' ||
    typeof link['expiresAt'] !== 'string'
  )
    return unavailable;
  const expires = Date.parse(link['expiresAt']);
  if (!Number.isFinite(expires) || expires <= now) return unavailable;
  return {
    ...unavailable,
    status: expires - now < 7 * 86400000 ? 'warn' : 'pass',
    summary:
      expires - now < 7 * 86400000
        ? 'Exact worker link is reachable but its manager authorization expires within seven days.'
        : 'Native T3 authenticated link reaches the exact enrolled worker environment. This checks connected access, not a model task.',
  };
}

export async function observedIdentity(
  node: FleetNode,
  run: Runner
): Promise<string | undefined> {
  const server = await run(
    [
      ...sshArgs(node),
      'curl --fail --silent --max-time 5 http://127.0.0.1:3773/.well-known/t3/environment',
    ],
    { timeoutMs: 15_000 }
  );
  const identity: unknown = JSON.parse(server.stdout);
  return server.ok &&
    record(identity) &&
    typeof identity['environmentId'] === 'string'
    ? identity['environmentId']
    : undefined;
}

/** The restart that a worker's T3 is still recovering from: its link needs
 * about this long to reconnect (`reconnectMs` of a sync that restarted it). */
const RECOVERING_MS = 180_000;

/** One session to the worker: does its T3 answer locally, what state is its
 * unit in, and when did the watchdog last restart it? The unit is the
 * headless one when that is enabled, else the desktop one (`t3-health.sh`).
 */
const WORKER_PROBE = [
  'if curl --fail --silent --max-time 5 -o /dev/null http://127.0.0.1:3773/.well-known/t3/environment; then echo answers; else echo silent; fi',
  'state=; for u in t3code-headless.service t3code-desktop.service; do if systemctl --user is-enabled --quiet "$u" 2>/dev/null; then state=$(systemctl --user show --property=ActiveState --value "$u" 2>/dev/null); break; fi; done; printf "%s\\n" "$state"',
  `tail -n ${policy.t3Service.watchdogLogLines} "$HOME/${T3_WATCHDOG_LOG}" 2>/dev/null | grep '"event":"restarted"' | tail -n 1 || true`,
].join('; ');

/** The first cause that explains a link that is listed but not reachable,
 * from the manager outwards: its own Tailscale, the worker on the tailnet,
 * the worker's T3 (restarting, or not answering) and last the relay: T3
 * answers on the worker but the manager's link does not reach it. Each word
 * is a code a runbook entry explains; nothing but these fixed words and the
 * worker's id leaves the probes.
 */
async function withCause(
  node: FleetNode,
  run: Runner,
  check: Check,
  now: number
): Promise<Check> {
  const [code, action] = await cause(node, run, now);
  return {
    ...check,
    summary: `${code}: ${CAUSES[code]} (${check.summary})`,
    remedy: { action },
  };
}

const CAUSES = {
  T3_LINK_TAILSCALE_DOWN:
    'the manager cannot reach the worker over the tailnet, so its link to T3 cannot connect',
  T3_LINK_T3_RESTARTING:
    'the worker is restarting T3 and the manager’s link has not reconnected yet',
  T3_LINK_T3_NOT_ANSWERING:
    'the worker is reachable but its T3 does not answer its local API',
  T3_LINK_RELAY_DOWN:
    'the worker’s T3 answers on the worker, but the manager’s link does not reach it',
} as const;

type Cause = [keyof typeof CAUSES, string];

async function cause(
  node: FleetNode,
  run: Runner,
  now: number
): Promise<Cause> {
  return (await tailnetCause(node, run)) ?? (await workerCause(node, run, now));
}

/** Tailscale on the manager, or the worker on the tailnet. */
async function tailnetCause(
  node: FleetNode,
  run: Runner
): Promise<Cause | undefined> {
  const tailnet = await discoverTailnet(run);
  const self = tailnet.computers.find((computer) => computer.self);
  const peer = node.tailscaleId
    ? tailnet.computers.find((computer) => computer.id === node.tailscaleId)
    : undefined;
  if (!self?.online)
    return [
      'T3_LINK_TAILSCALE_DOWN',
      'Tailscale on the manager is not running or signed in. Run tailscale status on the manager, bring it up, then run check again.',
    ];
  if (peer && !peer.online)
    return [
      'T3_LINK_TAILSCALE_DOWN',
      `The worker ${node.id} is offline on the tailnet. Check that it is powered on and that tailscaled runs on it (homelab tailnet lists what Tailscale sees).`,
    ];
  return undefined;
}

/** What one session to the worker says about its T3. */
async function workerCause(
  node: FleetNode,
  run: Runner,
  now: number
): Promise<Cause> {
  const probed = await run([...sshArgs(node), WORKER_PROBE], {
    timeoutMs: 20_000,
  });
  const [answer, state, restart] = probed.stdout.split('\n');
  if (!probed.ok || (answer !== 'answers' && answer !== 'silent'))
    return [
      'T3_LINK_TAILSCALE_DOWN',
      `The worker ${node.id} did not answer over SSH although the tailnet lists it online. Check tailscaled and sshd on it, then run check again.`,
    ];
  const restartedAt = Number(/"t":(\d+)/.exec(restart ?? '')?.[1]) * 1000;
  const recently =
    Number.isFinite(restartedAt) && now - restartedAt < RECOVERING_MS;
  if (/^(activating|deactivating|reloading)$/.test(state ?? '') || recently)
    return [
      'T3_LINK_T3_RESTARTING',
      'T3 was restarted a moment ago, by the watchdog or a sync. Run check again in a few minutes; if it keeps restarting, see worker:t3-stability.',
    ];
  if (answer === 'silent')
    return [
      'T3_LINK_T3_NOT_ANSWERING',
      'T3 does not answer on the worker. See worker:t3-health and worker:t3-stability, and the hang snapshots under ~/.local/state/personal/t3-hangs on the worker.',
    ];
  return [
    'T3_LINK_RELAY_DOWN',
    'T3 runs and answers on the worker, so the path from the manager is at fault. Check the private route to the worker’s T3 (t3:private-route) and the link in T3 Connections on the manager.',
  ];
}
