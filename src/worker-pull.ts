import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { runLockedCommand as runCommand } from './runner';
import { readBucket } from './state/bucket';
import { pullStore } from './pull/store';
import { DEFAULT_DRIFT_CHECK_MS, reconcileNode } from './pull/reconcile';
import type { NodePullRole } from './pull/types';
import { hostId } from './topology';
import { fleet } from './fleet-config';

function parseDriftMs(raw: string | undefined): number {
  const minutes = Number(raw ?? '');
  return Number.isFinite(minutes) && minutes > 0
    ? minutes * 60 * 1000
    : DEFAULT_DRIFT_CHECK_MS;
}

function resolvePullConfig(home: string) {
  const role: NodePullRole = process.argv.includes('--manager')
    ? 'manager'
    : 'worker';
  const node =
    process.env['HOMELAB_NODE']?.trim() ||
    (role === 'manager' ? fleet.manager.id : hostId(hostname()));
  const defaultBucket = join(
    home,
    role === 'manager'
      ? '.config/homelab/bucket.json'
      : '.config/homelab/worker-bucket.json'
  );
  const bucketFile =
    process.env['HOMELAB_WORKER_BUCKET']?.trim() ||
    process.env['HOMELAB_BUCKET']?.trim() ||
    defaultBucket;
  return {
    role,
    node,
    bucketFile,
    driftCheckIntervalMs: parseDriftMs(
      process.env['HOMELAB_PULL_DRIFT_MINUTES']
    ),
  };
}

/** Unified pull agent entrypoint invoked by both the Ubuntu worker timer
 * (`homelab-worker-pull.service`) and the macOS manager LaunchAgent
 * (`dev.homelab.manager-pull`).
 */
async function main(): Promise<void> {
  const home = homedir();
  const { role, node, bucketFile, driftCheckIntervalMs } =
    resolvePullConfig(home);
  const store = pullStore(readBucket(bucketFile));
  if (!store) {
    process.stderr.write(
      `homelab-pull (${role}): no bucket configured at ${bucketFile}\n`
    );
    process.exitCode = 1;
    return;
  }
  const outcome = await reconcileNode({
    node,
    role,
    home,
    store,
    run: runCommand,
    driftCheckIntervalMs,
    force: process.argv.includes('--force'),
  });
  process.stdout.write(
    JSON.stringify({ version: 1, node, role, ...outcome }) + '\n'
  );
  if (outcome.action === 'applied' && !outcome.status.ok) process.exitCode = 1;
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'pull failed';
    process.stderr.write(`homelab-pull: ${message}\n`);
    process.exitCode = 1;
  });
}
