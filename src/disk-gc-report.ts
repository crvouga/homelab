import type { Check, Runner } from './types';

/** What the disk GC (ansible/ubuntu/disk-gc.py --report) leaves after a run:
 * when it finished, what it reclaimed by category, and what the agent
 * worktrees, the package stores and the tool installs hold on disk.
 */
export interface DiskGcReport {
  finished: number;
  operationFailures?: number;
  targetUsedPercent?: number;
  usedPercentAfter?: number;
  disposable: boolean;
  reclaimedMiB: number;
  categoriesMiB: Record<string, number>;
  inventory: Inventory;
}

interface Footprint {
  worktreesMiB: number;
  storesMiB: number;
  toolsMiB: number;
  hardlinkedPercent: number;
  sameFilesystem: boolean | null;
}

type Inventory =
  | { status: 'pending'; started: number }
  | { status: 'deferred' }
  | { status: 'complete'; footprint: Footprint };

const number = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function operationFailures(
  value: Record<string, unknown>
): Pick<DiskGcReport, 'operationFailures'> {
  return number(value['operationFailures'])
    ? { operationFailures: value['operationFailures'] }
    : {};
}

/** The report at `path`, or null when there is none or it is not one the
 * collector wrote. Only its numbers are kept; nothing else is reported.
 */
export async function readDiskGcReport(
  run: Runner,
  path: string
): Promise<DiskGcReport | null> {
  const result = await run(['cat', path], { timeoutMs: 10_000 });
  if (!result.ok) return null;
  let value: Record<string, unknown>;
  try {
    value = JSON.parse(result.stdout) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || value['version'] !== 1)
    return null;
  const finished = value['finished'];
  const reclaimedMiB = value['reclaimedMiB'];
  const inventory = readInventory(value);
  if (!number(finished) || !number(reclaimedMiB) || !inventory) return null;
  return {
    finished,
    ...operationFailures(value),
    ...(number(value['usedPercentAfter']) && number(value['targetUsedPercent'])
      ? {
          usedPercentAfter: value['usedPercentAfter'],
          targetUsedPercent: value['targetUsedPercent'],
        }
      : {}),
    disposable: value['disposable'] === true,
    reclaimedMiB,
    categoriesMiB: readCategories(value),
    inventory,
  };
}

function readCategories(
  value: Record<string, unknown>
): Record<string, number> {
  return typeof value['categoriesMiB'] === 'object' &&
    value['categoriesMiB'] !== null
    ? Object.fromEntries(
        Object.entries(value['categoriesMiB'] as Record<string, unknown>)
          .filter(([name, mib]) => /^[a-z_]{1,32}$/.test(name) && number(mib))
          .map(([name, mib]) => [name, mib as number])
      )
    : {};
}

function readInventory(value: Record<string, unknown>): Inventory | null {
  const metadata = value['inventory'];
  if (metadata !== undefined) {
    if (!metadata || typeof metadata !== 'object') return null;
    const { status, started } = metadata as Record<string, unknown>;
    if (status === 'pending' && number(started)) return { status, started };
    if (status === 'deferred') return { status };
    if (status !== 'complete') return null;
  }
  return readFootprint(value);
}

function readFootprint(value: Record<string, unknown>): Inventory | null {
  // Reports predating the inventory phase already include a full footprint.
  const {
    worktreesMiB,
    storesMiB,
    toolsMiB,
    hardlinkedPercent,
    sameFilesystem,
  } = value;
  if (
    !number(worktreesMiB) ||
    !number(storesMiB) ||
    !number(toolsMiB) ||
    !number(hardlinkedPercent)
  )
    return null;
  return {
    status: 'complete',
    footprint: {
      worktreesMiB,
      storesMiB,
      toolsMiB,
      hardlinkedPercent,
      sameFilesystem:
        typeof sameFilesystem === 'boolean' ? sameFilesystem : null,
    },
  };
}

const gib = (mib: number): string => `${(mib / 1024).toFixed(1)} GiB`;

/** One line for check: the last run, what it reclaimed by category,
 * and what the worktrees, package stores and tool installs hold. */
export function describeDiskGc(report: DiskGcReport, now: number): string {
  const minutes = Math.max(0, Math.round((now - report.finished) / 60));
  const categories = Object.entries(report.categoriesMiB)
    .filter(([, mib]) => mib > 0)
    .map(([name, mib]) => `${name.replaceAll('_', ' ')} ${mib}`)
    .join(', ');
  return [
    `The disk GC${report.disposable ? ' (disposable storage)' : ''} last ran ${minutes} min ago and reclaimed ${report.reclaimedMiB} MiB${categories ? ` (${categories})` : ''}`,
    describeInventory(report.inventory, now),
  ].join('; ');
}

function inventoryOverdue(inventory: Inventory, now: number): boolean {
  return inventory.status === 'pending' && now - inventory.started > 60;
}

function describeInventory(inventory: Inventory, now: number): string {
  if (inventory.status === 'pending')
    return inventoryOverdue(inventory, now)
      ? 'DISK_GC_INVENTORY_STALE: footprint inventory is overdue.'
      : 'footprint inventory is in progress.';
  if (inventory.status === 'deferred')
    return 'footprint inventory was deferred.';
  const { worktreesMiB, storesMiB, toolsMiB, hardlinkedPercent } =
    inventory.footprint;
  return `worktrees hold ${gib(worktreesMiB)}, package stores ${gib(storesMiB)}, tool installs ${gib(toolsMiB)}; ${hardlinkedPercent}% of the worktrees' and stores' bytes are hardlinked.`;
}

export const STORE_FILESYSTEM_REMEDY =
  'Hardlinks cannot cross filesystems, so every install copies its packages instead of linking them from the shared store. Keep the package stores (~/.local/share/pnpm/store, ~/.bun/install/cache) on the filesystem of the agent worktrees (~/.t3/worktrees): move whichever is mounted elsewhere, or unset an override of pnpm_config_store_dir or BUN_INSTALL_CACHE_DIR.';

/** What a node's report says, as the check `id`: a store on another
 * filesystem than the worktrees warns, since nothing is linked then. */
export function diskGcReportCheck(
  id: string,
  report: DiskGcReport,
  now: number
): Check {
  const summary = describeDiskGc(report, now);
  const otherFilesystem =
    report.inventory.status === 'complete' &&
    report.inventory.footprint.sameFilesystem === false;
  if (report.operationFailures)
    return {
      id,
      status: 'warn',
      summary: `DISK_GC_OPERATIONS_FAILED ${report.operationFailures}. ${summary}`,
      remedy: {
        action:
          'Inspect the collector service result. A managed cleanup or fetch failed or was refused by the disk reserve; restore capacity and credentials before retrying collection. The last run does not prove successful cleanup.',
      },
    };
  if (
    report.usedPercentAfter !== undefined &&
    report.targetUsedPercent !== undefined &&
    report.usedPercentAfter > report.targetUsedPercent
  )
    return {
      id,
      status: 'warn',
      summary: `DISK_TARGET_UNMET: ${report.usedPercentAfter.toFixed(2)}% used after safe collection, above the ${report.targetUsedPercent}% target. ${summary}`,
      remedy: {
        action:
          'Inspect the remaining protected data and the GC service result. Add disk capacity if live data exceeds the target.' +
          (otherFilesystem ? ' ' + STORE_FILESYSTEM_REMEDY : ''),
      },
    };
  if (inventoryOverdue(report.inventory, now))
    return {
      id,
      status: 'warn',
      summary,
      remedy: {
        action:
          'Inspect the collector service and storage I/O pressure. Cleanup reported its outcome before inventory began.',
      },
    };
  return otherFilesystem
    ? {
        id,
        status: 'warn',
        summary: `PACKAGE_STORE_OTHER_FILESYSTEM ${summary}`,
        remedy: { action: STORE_FILESYSTEM_REMEDY },
      }
    : { id, status: 'pass', summary };
}
