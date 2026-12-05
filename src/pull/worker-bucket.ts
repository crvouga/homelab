import { FleetUsageError } from '../errors';
import type { Bucket } from '../state/bucket';

export const WORKER_ACCESS_KEY_ID_ENV = 'HOMELAB_WORKER_BUCKET_ACCESS_KEY_ID';
export const WORKER_SECRET_KEY_ENV = 'HOMELAB_WORKER_BUCKET_SECRET_ACCESS_KEY';

/** Serializes the worker-scoped bucket configuration delivered once to
 * ~/.config/homelab/worker-bucket.json (mode 0600) during worker enrollment.
 * Prefers dedicated worker credentials from the environment when set so
 * manager credentials never need to leave the manager.
 */
export function serializeWorkerBucket(
  bucket: Bucket,
  env: NodeJS.ProcessEnv = process.env
): string {
  if (bucket.kind === 'directory') {
    return (
      JSON.stringify({ version: 1, directory: bucket.path }, null, 2) + '\n'
    );
  }
  const workerId = env[WORKER_ACCESS_KEY_ID_ENV]?.trim();
  const workerSecret = env[WORKER_SECRET_KEY_ENV]?.trim();
  if (Boolean(workerId) !== Boolean(workerSecret)) {
    throw new FleetUsageError(
      `Set both ${WORKER_ACCESS_KEY_ID_ENV} and ${WORKER_SECRET_KEY_ENV}, or neither.`
    );
  }
  const accessKeyId = workerId || bucket.accessKeyId;
  const secretAccessKey = workerSecret || bucket.secretAccessKey;
  return (
    JSON.stringify(
      {
        version: 1,
        bucket: bucket.bucket,
        ...(bucket.endpoint ? { endpoint: bucket.endpoint } : {}),
        ...(bucket.region ? { region: bucket.region } : {}),
        prefix: bucket.prefix,
        ...(accessKeyId && secretAccessKey
          ? { accessKeyId, secretAccessKey }
          : {}),
      },
      null,
      2
    ) + '\n'
  );
}
