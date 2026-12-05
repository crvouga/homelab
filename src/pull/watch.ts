import { readCurrentPointer, readNodeStatus, type PullStore } from './store';

export interface NodePullOverview {
  state: 'converged' | 'failed' | 'parked' | 'pending';
  revision: string | null;
  verifiedAt?: string;
  failureCode?: string;
}

export interface FleetPullOverview {
  deploymentId: string;
  revision: string;
  publishedAt: string;
  nodes: Record<string, NodePullOverview>;
}

/** Reads the published current deployment and each node's (manager + workers)
 * pull report from the bucket so `watch` can show who has converged, failed,
 * parked, or not yet checked in.
 */
export async function inspectPullFleet(
  store: PullStore,
  nodeIds: string[]
): Promise<FleetPullOverview | null> {
  const pointer = await readCurrentPointer(store).catch(() => null);
  if (!pointer) return null;
  const entries = await Promise.all(
    nodeIds.map(async (id): Promise<[string, NodePullOverview]> => {
      const status = await readNodeStatus(store, id).catch(() => null);
      if (!status) return [id, { state: 'pending', revision: null }];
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
    nodes: Object.fromEntries(entries),
  };
}

export function formatPullOverview(overview: FleetPullOverview): string {
  const counts = { converged: 0, failed: 0, parked: 0, pending: 0 };
  for (const entry of Object.values(overview.nodes)) counts[entry.state]++;
  const parts = [
    `${counts.converged} converged`,
    ...(counts.pending ? [`${counts.pending} pending`] : []),
    ...(counts.failed ? [`${counts.failed} failed`] : []),
    ...(counts.parked ? [`${counts.parked} parked`] : []),
  ];
  return `pull ${overview.deploymentId.slice(0, 12)} (${overview.revision.slice(0, 12)}): ${parts.join(', ')}`;
}
