import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { runLockedCommand as runCommand } from './runner';
import { readBucket } from './state/bucket';
import { pullStore } from './pull/store';
import { DEFAULT_DRIFT_CHECK_MS, reconcileWorker } from './pull/reconcile';
import { hostId } from './topology';

/** Worker pull agent entrypoint invoked by homelab-worker-pull.service.
 * Reads ~/.config/homelab/worker-bucket.json (mode 0600), reconciles the
 * approved deployment locally, and writes structured status back to the bucket.
 */
async function main(): Promise<void> {
  const home = homedir();
  const node = process.env['HOMELAB_NODE']?.trim() || hostId(hostname());
  const bucketFile =
    process.env['HOMELAB_WORKER_BUCKET']?.trim() ||
    join(home, '.config/homelab/worker-bucket.json');
  const bucket = readBucket(bucketFile);
  const store = pullStore(bucket);
  if (!store) {
    process.stderr.write(
      'homelab-worker-pull: no worker bucket configured at ~/.config/homelab/worker-bucket.json\n'
    );
    process.exitCode = 1;
    return;
  }
  const driftMinutes = Number(process.env['HOMELAB_PULL_DRIFT_MINUTES'] ?? '');
  const driftCheckIntervalMs =
    Number.isFinite(driftMinutes) && driftMinutes > 0
      ? driftMinutes * 60 * 1000
      : DEFAULT_DRIFT_CHECK_MS;
  const force = process.argv.includes('--force');
  const outcome = await reconcileWorker({
    node,
    home,
    store,
    run: runCommand,
    driftCheckIntervalMs,
    force,
  });
  process.stdout.write(JSON.stringify({ version: 1, node, ...outcome }) + '\n');
  if (outcome.action === 'applied' && !outcome.status.ok) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'pull failed';
    process.stderr.write(`homelab-worker-pull: ${message}\n`);
    process.exitCode = 1;
  });
}
