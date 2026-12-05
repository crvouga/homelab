import { readCurrentPointer, readWorkerStatus, type PullStore } from './store';

import { staleVerification } from './types';

export interface WorkerPullOverview {
  state: 'converged' | 'failed' | 'parked' | 'pending' | 'stale' | 'unreadable';
  revision: string | null;
  verifiedAt?: string;
  failureCode?: string;
}

export interface FleetPullOverview {
  deploymentId: string;
  revision: string;
  publishedAt: string;
  workers: Record<string, WorkerPullOverview>;
}

/** Reads the published current deployment and each worker's pull report from
 * the bucket so `watch` can show who has converged, failed, parked, or not
 * yet checked in.
 */
export async function inspectPullFleet(
  store: PullStore,
  workerIds: string[],
  now = new Date()
): Promise<FleetPullOverview | null> {
  const pointer = await readCurrentPointer(store);
  if (!pointer) return null;
  const entries = await Promise.all(
    workerIds.map(async (id): Promise<[string, WorkerPullOverview]> => {
      let status;
      try {
        status = await readWorkerStatus(store, id);
      } catch {
        return [
          id,
          {
            state: 'unreadable',
            revision: null,
            failureCode: 'PULL_STATUS_READ_FAILED',
          },
        ];
      }
      if (!status)
        return [
          id,
          {
            state: 'pending',
            revision: null,
            failureCode: 'PULL_NEVER_REPORTED',
          },
        ];
      if (staleVerification(status.verifiedAt, now))
        return [
          id,
          {
            state: 'stale',
            revision: status.revision,
            verifiedAt: status.verifiedAt,
            failureCode: 'PULL_VERIFICATION_STALE',
          },
        ];
      if (status.deploymentId !== pointer.deploymentId) {
        return [
          id,
          {
            state: 'pending',
            revision: status.lastVerifiedRevision ?? status.revision,
            verifiedAt: status.verifiedAt,
          },
        ];
      }
      return [
        id,
        {
          state: status.status,
          revision: status.revision,
          verifiedAt: status.verifiedAt,
          ...(status.failureCode ? { failureCode: status.failureCode } : {}),
        },
      ];
    })
  );
  return {
    deploymentId: pointer.deploymentId,
    revision: pointer.revision,
    publishedAt: pointer.publishedAt,
    workers: Object.fromEntries(entries),
  };
}

export function formatPullOverview(overview: FleetPullOverview): string {
  const counts = {
    converged: 0,
    failed: 0,
    parked: 0,
    pending: 0,
    stale: 0,
    unreadable: 0,
  };
  for (const entry of Object.values(overview.workers)) counts[entry.state]++;
  const parts = [
    `${counts.converged} converged`,
    ...(counts.stale ? [`${counts.stale} stale`] : []),
    ...(counts.unreadable ? [`${counts.unreadable} unreadable`] : []),
    ...(counts.pending ? [`${counts.pending} pending`] : []),
    ...(counts.failed ? [`${counts.failed} failed`] : []),
    ...(counts.parked ? [`${counts.parked} parked`] : []),
  ];
  return `pull ${overview.deploymentId.slice(0, 12)} (${overview.revision.slice(0, 12)}): ${parts.join(', ')}`;
}
