import { playbookConnection } from './ssh';
import type { PackagePlaybook } from './platform/ansible';
import { protectionWaitsForReboot } from './platform/resource-verify';
import { blocking, type Check, type FleetNode } from './types';

/** Why converge reboots a worker: its first converge, which nothing can be
 * running on yet, or a maintenance reboot the operator asked for
 * (`--maintenance-reboot`) to apply installed updates.
 */
export type RebootReason = 'first-converge' | 'maintenance';

/** The boot-policy codes a reboot settles: the managed power files were
 * written after this boot, or the running login manager has not loaded them.
 */
const SETTLED_BY_REBOOT = [
  'UBUNTU_MAINTENANCE_REBOOT_PENDING',
  'UBUNTU_SESSION_POLICY_PENDING',
];

/** The converge ran (its bootstrap passed) and says a reboot is needed. */
export function rebootNeeded(checks: Check[]): boolean {
  if (
    checks.some((check) => check.id.startsWith('bootstrap:') && blocking(check))
  )
    return false;
  return checks.some(
    (check) =>
      (check.id === 'ubuntu:boot-policy' &&
        SETTLED_BY_REBOOT.includes(check.summary)) ||
      (check.id === 'worker:reboot-pending' && check.status !== 'pass') ||
      protectionWaitsForReboot(check)
  );
}

/** What a maintenance run did to a worker before converging it again, and
 * the summary each reports when it did not complete.
 */
const MAINTENANCE: Record<string, string> = {
  'worker:reboot': 'WORKER_REBOOT_FAILED',
  'worker:tailscale-upgrade': 'WORKER_TAILSCALE_UPGRADE_FAILED',
};

/** A maintenance run goes on to the next worker only once this one is back
 * and ready: a reboot or a Tailscale upgrade that failed, or one after which
 * the worker is not ready, stops the rest.
 */
export function maintenanceStopsRollout(node: { checks: Check[] }): boolean {
  const done = node.checks.filter((check) => check.id in MAINTENANCE);
  if (done.some((check) => check.summary === MAINTENANCE[check.id]))
    return true;
  return (
    done.some((check) => check.status === 'pass') && node.checks.some(blocking)
  );
}

/** Explicit maintenance settles the same pending boot state as first converge,
 * and refuses a failed bootstrap before selecting a reboot. */
export function updatesPending(checks: Check[]): boolean {
  return rebootNeeded(checks);
}

/** Where a worker keeps what converge manages, under the account home. */
export const MANAGED_WORKSPACE = '/.local/share/personal/fleet';

/** The home of the account a roster entry converges, from its workspace. */
export function workerHome(node: FleetNode): string | null {
  return node.workspace.endsWith(MANAGED_WORKSPACE)
    ? node.workspace.slice(0, -MANAGED_WORKSPACE.length) || null
    : null;
}

/** Said when no account home is known for a worker: the roster entry names a
 * workspace elsewhere and the worker did not report its home.
 */
export const HOME_UNKNOWN =
  'The worker did not report its account home and the roster workspace is not under it, so the playbook was not applied. Check that the SSH alias logs in, or set the roster workspace to <home>/.local/share/personal/fleet, then rerun converge.';

/** How a playbook the manager applies reaches a worker: `user@alias` only
 * for a worker whose account this run created; a worker reached from
 * declared data logs in as its declared account. Null without an account
 * home in the roster.
 */
export function playbookAddress(node: FleetNode): {
  target: string;
  login: string;
  home: string;
  ssh_options: string;
} | null {
  const home = workerHome(node);
  if (!home) return null;
  const connection = playbookConnection(node);
  const [login, target] = node.ssh.includes('@')
    ? node.ssh.split('@', 2)
    : [connection.user ?? '', node.ssh];
  return {
    target: target!,
    login: login!,
    home,
    ssh_options: connection.options,
  };
}

/** Reboots one worker through ansible/ubuntu/reboot.yml, run from the
 * manager: only while its T3 runs no agent turn (unless `force`), waiting
 * until it answers again. The play's output is read for its own codes only.
 */
export async function rebootWorker(
  node: FleetNode,
  request: { revision: string; reason: RebootReason; force?: boolean },
  playbook: PackagePlaybook
): Promise<Check> {
  const address = playbookAddress(node);
  if (!address)
    return {
      id: 'worker:reboot',
      status: 'fail',
      summary: 'WORKER_REBOOT_FAILED',
      remedy: {
        action: `${HOME_UNKNOWN} The worker was not rebooted.`,
      },
    };
  const result = await playbook(
    'ubuntu/reboot.yml',
    {
      ...address,
      revision: request.revision,
      reason: request.reason,
      force: Boolean(request.force),
    },
    // The play waits up to 900 seconds for the worker to answer again.
    1_200_000
  );
  if (result.ok)
    return {
      id: 'worker:reboot',
      status: 'pass',
      summary:
        request.reason === 'first-converge'
          ? 'Rebooted once after its first converge, which no agent turn ran on; it answered again and was converged once more.'
          : 'Rebooted for maintenance while no agent turn ran; it answered again and was converged once more.',
    };
  if (result.stdout.includes('WORKER_REBOOT_BUSY'))
    return {
      id: 'worker:reboot',
      // A busy worker is left alone, and the others still go: its boot
      // policy or its pending updates still say a reboot is needed.
      status: 'warn',
      summary: 'WORKER_REBOOT_BUSY',
      remedy: {
        action:
          'An agent turn is running on the worker, so it was not rebooted. Rerun converge --maintenance-reboot once the turn has ended, or add --force to end it.',
      },
    };
  return {
    id: 'worker:reboot',
    status: 'fail',
    summary: 'WORKER_REBOOT_FAILED',
    remedy: {
      action:
        'The reboot did not complete, or the worker did not answer within 15 minutes. Check its console with the provider, then rerun converge.',
    },
  };
}
