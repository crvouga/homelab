import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fleet, secret, fleetJson } from '../fleet-config';
import {
  deliver,
  observe,
  parseMemory,
  revisionChange,
  transitions,
  type Notification,
  type NotifyConfig,
  type WatchMemory,
} from '../notify';
import { connection } from '../state/connection';
import { pullStore } from '../pull/store';
import {
  formatPullOverview,
  inspectPullFleet,
  type FleetPullOverview,
} from '../pull/watch';
import { loadEnrollment } from '../state/enrollment';
import type { Enrollment } from '../machine/state';
import { selectionText } from '../revision-selection';
import type { Bucket } from '../state/bucket';
import type { SecretsProvider } from '../secrets';
import type { Check, NodeReport } from '../types';
import type { CommandOutcome } from './contracts';

export interface FleetWatchOptions {
  test?: boolean;
}

/** What the watcher remembers between runs, kept in the bucket beside the
 * fleet state. Its time is the heartbeat an off-machine check reads.
 */
export interface WatchStore {
  read: () => Promise<string | null>;
  write: (text: string) => Promise<void>;
}

/** The revision the fleet is to run, as the fleet state records it. */
export interface WatchedRevision {
  approved: string;
  applied: string | null;
  /** What selected the approved revision and when, once a run recorded it. */
  selectedBy?: NonNullable<Enrollment['selectedBy']>;
}

export interface FleetWatchServices {
  notify: NotifyConfig | undefined;
  /** The approved revision and what selected it; null when none is approved. */
  revision?: () => Promise<WatchedRevision | null>;
  /** Pull convergence status from the bucket; null when none is published. */
  pullStatus?: () => Promise<FleetPullOverview | null>;
  /** The machines as `check --workers` sees them now. */
  status: () => Promise<NodeReport[]>;
  store: WatchStore | null;
  secrets: SecretsProvider;
  send: typeof fetch;
  now: () => Date;
  /** Parks the workers `worker:idle` warns about; only when fleet.json turns
   * parking.autoPark on. One check per worker it parked or could not.
   */
  autoPark?: (reports: NodeReport[]) => Promise<Check[]>;
}

/** Sends one test notification and nothing else. */
async function testNotification(
  services: FleetWatchServices
): Promise<CommandOutcome> {
  const test: Notification = { event: 'test', node: 'notify', checks: [] };
  const checks = services.notify
    ? await deliver(services.notify, test, services.secrets, services.send)
    : [unconfigured('fail')];
  return outcome(checks, [test]);
}

/** The notification for an approved revision that is another one than at
 * the previous run, and what this run remembers of it. A fleet state that
 * could not be read keeps the revision seen last.
 */
function revisionSeen(
  previous: WatchMemory | null,
  revision: WatchedRevision | null
): { notifications: Notification[]; remembered: { revision?: string } } {
  const approved = revision?.approved ?? previous?.revision;
  return {
    notifications: revisionChange(
      previous,
      revision?.approved,
      revision?.selectedBy && selectionText(revision.selectedBy)
    ),
    remembered: approved ? { revision: approved } : {},
  };
}

/** Compares the fleet's health and its approved revision with the previous
 * run and notifies on transitions only. `--test` sends one test notification
 * and nothing else.
 */
export async function fleetWatch(
  options: FleetWatchOptions,
  services: FleetWatchServices
): Promise<CommandOutcome> {
  const { notify } = services;
  if (options.test) return testNotification(services);
  const previous = services.store
    ? parseMemory(await services.store.read().catch(() => null))
    : null;
  const reports = await services.status();
  const observed = observe(reports);
  const health = transitions(
    previous,
    observed,
    services.now(),
    notify?.repeatHours ?? 0
  );
  const checks: Check[] = [];
  const [revision, pullStatus] = await Promise.all([
    services.revision?.().catch(() => null) ?? null,
    services.pullStatus?.().catch(() => {
      checks.push({
        id: 'worker:pull-sync',
        status: 'fail',
        summary: 'PULL_DEPLOYMENT_READ_FAILED',
        remedy: {
          action: 'Verify bucket access and the current deployment pointer.',
        },
      });
      return null;
    }) ?? null,
  ]);
  const seen = revisionSeen(previous, revision);
  const notifications = [...seen.notifications, ...health.notifications];
  const memory = { ...health.memory, ...seen.remembered };
  checks.push(...pullChecks(pullStatus));
  if (notify) {
    for (const notification of notifications)
      checks.push(
        ...(await deliver(
          notify,
          notification,
          services.secrets,
          services.send
        ))
      );
  } else {
    checks.push(unconfigured('warn'));
  }
  if (services.autoPark) checks.push(...(await services.autoPark(reports)));
  checks.push(await heartbeat(services.store, JSON.stringify(memory)));
  return outcome(checks, notifications, revision, pullStatus);
}

function pullChecks(pullStatus: FleetPullOverview | null): Check[] {
  const checks: Check[] = [];
  for (const [node, report] of Object.entries(pullStatus?.workers ?? {})) {
    checks.push({
      id: 'worker:pull-sync',
      status: ['converged', 'parked'].includes(report.state)
        ? 'pass'
        : report.state === 'pending'
          ? 'warn'
          : 'fail',
      summary: `${node}: ${report.failureCode ?? report.state}`,
      ...(['pending', 'stale'].includes(report.state)
        ? {
            remedy: {
              action:
                'Check the worker timer. From the manager, restore a missing timer over SSH.',
              command: `homelab converge --node ${node}`,
            },
          }
        : report.state === 'unreadable'
          ? {
              remedy: {
                action:
                  'Verify bucket read access and the worker status document.',
              },
            }
          : {}),
    });
  }
  return checks;
}

function unconfigured(status: 'warn' | 'fail'): Check {
  return {
    id: 'notify:configured',
    status,
    summary: 'NOTIFY_NOT_CONFIGURED',
    remedy: {
      action: `Add a "notify" block with its targets to ${fleetJson()}, and store each target address as its secret (notify-webhook-url, notify-ntfy-url).`,
    },
  };
}

async function heartbeat(
  store: WatchStore | null,
  text: string
): Promise<Check> {
  const id = 'watch:heartbeat';
  if (!store)
    return {
      id,
      status: 'warn',
      summary: 'WATCH_HEARTBEAT_NO_BUCKET',
      remedy: {
        action: `Name the bucket under "state" in ${fleetJson()}: the heartbeat and what the watcher remembers are kept there.`,
      },
    };
  return store.write(text).then(
    () => ({
      id,
      status: 'pass' as const,
      summary: 'The heartbeat and the health of each machine were stored.',
    }),
    () => ({
      id,
      status: 'fail' as const,
      summary: 'WATCH_HEARTBEAT_UNWRITTEN',
      remedy: {
        action:
          'Check the bucket credentials this run was given (homelab state shows the connection).',
      },
    })
  );
}

/** `revision 0123456789ab selected by --revision at 2026-11-01T10:00:00.000Z`. */
function revisionLine(revision: WatchedRevision): string {
  const by = revision.selectedBy;
  return `revision ${revision.approved.slice(0, 12)}${
    by ? ` selected by ${selectionText(by)} at ${by.at}` : ''
  }${revision.applied === revision.approved ? '' : ' (not applied to the whole fleet)'}`;
}

function outcome(
  checks: Check[],
  notifications: Notification[],
  revision: WatchedRevision | null = null,
  pullStatus: FleetPullOverview | null = null
): CommandOutcome {
  const ok = !checks.some((check) => check.status === 'fail');
  const lines = [
    ...(revision ? [revisionLine(revision)] : []),
    ...(pullStatus ? [formatPullOverview(pullStatus)] : []),
    ...notifications.map(
      (entry) =>
        `${entry.event} ${entry.node}${entry.checks.length ? `: ${entry.checks.join(', ')}` : ''}`
    ),
    ...checks.map((check) => `${check.status} ${check.id} ${check.summary}`),
  ];
  return {
    exitCode: ok ? 0 : 1,
    data: {
      version: 1,
      command: 'notify',
      ok,
      ...(revision ? { revision } : {}),
      ...(pullStatus ? { pullStatus } : {}),
      notifications,
      checks,
    },
    text: lines.join('\n') || 'Nothing changed.',
  };
}

/** The watcher's object in the bucket, beside the fleet state. */
export const WATCH_OBJECT = 'watch.json';

export function bucketStore(bucket: Bucket | null): WatchStore | null {
  if (!bucket) return null;
  if (bucket.kind === 'directory') {
    const path = join(bucket.path, WATCH_OBJECT);
    return {
      read: () => readFile(path, 'utf8').catch(() => null),
      write: async (text) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text, { mode: 0o600 });
      },
    };
  }
  const client = new Bun.S3Client({
    bucket: bucket.bucket,
    ...(bucket.endpoint ? { endpoint: bucket.endpoint } : {}),
    ...(bucket.region ? { region: bucket.region } : {}),
    ...(bucket.accessKeyId && bucket.secretAccessKey
      ? {
          accessKeyId: bucket.accessKeyId,
          secretAccessKey: bucket.secretAccessKey,
        }
      : {}),
  });
  const file = client.file(`${bucket.prefix}/${WATCH_OBJECT}`);
  return {
    read: async () => ((await file.exists()) ? file.text() : null),
    write: async (text) => {
      await file.write(text, { type: 'application/json' });
    },
  };
}

/** The services of a real run, on the manager. */
export function watchServices(
  status: () => Promise<NodeReport[]>
): FleetWatchServices {
  const bucket = connection().bucket;
  const pull = pullStore(bucket);
  return {
    notify: fleet.notify,
    revision: watchedRevision,
    ...(pull
      ? {
          pullStatus: () =>
            inspectPullFleet(
              pull,
              fleet.workers.map((worker) => worker.id)
            ),
        }
      : {}),
    status,
    store: bucketStore(bucket),
    secrets: secret,
    send: fetch,
    now: () => new Date(),
  };
}

/** What the fleet state says the fleet is to run, and what selected it. */
async function watchedRevision(): Promise<WatchedRevision | null> {
  const enrollment = await loadEnrollment(null);
  if (!enrollment) return null;
  return {
    approved: enrollment.approvedRevision,
    applied: enrollment.appliedRevision ?? null,
    ...(enrollment.selectedBy ? { selectedBy: enrollment.selectedBy } : {}),
  };
}
