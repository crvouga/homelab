import { z } from 'zod';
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

const nonNegative = z.number().finite().nonnegative();

const RawDiskGcReportSchema = z.object({
  version: z.literal(1),
  finished: nonNegative,
  reclaimedMiB: nonNegative,
  operationFailures: z.unknown().optional(),
  targetUsedPercent: z.unknown().optional(),
  usedPercentAfter: z.unknown().optional(),
  disposable: z.unknown().optional(),
  categoriesMiB: z.record(z.string(), z.unknown()).optional(),
  inventory: z
    .discriminatedUnion('status', [
      z.object({ status: z.literal('pending'), started: nonNegative }),
      z.object({ status: z.literal('deferred') }),
      z.object({ status: z.literal('complete') }),
    ])
    .optional(),
  worktreesMiB: z.unknown().optional(),
  storesMiB: z.unknown().optional(),
  toolsMiB: z.unknown().optional(),
  hardlinkedPercent: z.unknown().optional(),
  sameFilesystem: z.unknown().optional(),
});

const FootprintSchema = z.object({
  worktreesMiB: nonNegative,
  storesMiB: nonNegative,
  toolsMiB: nonNegative,
  hardlinkedPercent: nonNegative,
  sameFilesystem: z
    .unknown()
    .transform((v) => (typeof v === 'boolean' ? v : null)),
});

/** The report at `path`, or null when there is none or it is not one the
 * collector wrote. Only its numbers are kept; nothing else is reported.
 */
export async function readDiskGcReport(
  run: Runner,
  path: string
): Promise<DiskGcReport | null> {
  const result = await run(['cat', path], { timeoutMs: 10_000 });
  if (!result.ok) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(result.stdout);
  } catch {
    return null;
  }
  const parsed = RawDiskGcReportSchema.safeParse(raw);
  if (!parsed.success) return null;
  const data = parsed.data;
  const inventory: Inventory | null =
    data.inventory && data.inventory.status !== 'complete'
      ? data.inventory
      : (() => {
          const fp = FootprintSchema.safeParse(data);
          return fp.success ? { status: 'complete', footprint: fp.data } : null;
        })();
  if (!inventory) return null;
  const failures = nonNegative.safeParse(data.operationFailures);
  const usedAfter = nonNegative.safeParse(data.usedPercentAfter);
  const targetUsed = nonNegative.safeParse(data.targetUsedPercent);
  const categoriesMiB = Object.fromEntries(
    Object.entries(data.categoriesMiB ?? {}).flatMap(([name, mib]) =>
      /^[a-z_]{1,32}$/.test(name) && nonNegative.safeParse(mib).success
        ? [[name, mib as number]]
        : []
    )
  );
  return {
    finished: data.finished,
    ...(failures.success ? { operationFailures: failures.data } : {}),
    ...(usedAfter.success && targetUsed.success
      ? { usedPercentAfter: usedAfter.data, targetUsedPercent: targetUsed.data }
      : {}),
    disposable: data.disposable === true,
    reclaimedMiB: data.reclaimedMiB,
    categoriesMiB,
    inventory,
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
