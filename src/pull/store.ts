import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import pWaitFor from 'p-wait-for';
import { atomicWriteFile } from './atomic-write';
import type { Bucket } from '../state/bucket';
import {
  buildDeploymentManifest,
  bundleObjectKey,
  CURRENT_DEPLOYMENT_OBJECT,
  manifestObjectKey,
  parseCurrentPointer,
  parseDeploymentManifest,
  parseWorkerStatus,
  staleVerification,
  sha256Hex,
  workerStatusObjectKey,
  type CurrentDeploymentPointer,
  type DeploymentSpec,
  type WorkerDeploymentManifest,
  type WorkerPullStatus,
} from './types';

/** Object store abstraction backed by an S3-compatible bucket or a directory. */
export interface PullStore {
  exists: (key: string) => Promise<boolean>;
  readText: (key: string) => Promise<string | null>;
  readBytes: (key: string) => Promise<Uint8Array | null>;
  writeText: (key: string, text: string, contentType?: string) => Promise<void>;
  writeBytes: (
    key: string,
    bytes: Uint8Array,
    contentType?: string
  ) => Promise<void>;
}

/** Creates a PullStore for the configured S3 or directory bucket. */
export function pullStore(bucket: Bucket | null): PullStore | null {
  if (!bucket) return null;
  return bucket.kind === 'directory'
    ? directoryPullStore(bucket.path)
    : s3PullStore(bucket);
}

function directoryPullStore(root: string): PullStore {
  const pathOf = (key: string) => join(root, key);
  const write = (key: string, data: string | Uint8Array) =>
    atomicWriteFile(pathOf(key), data);
  return {
    exists: async (key) =>
      stat(pathOf(key))
        .then((info) => info.isFile())
        .catch(() => false),
    readText: (key) =>
      readFile(pathOf(key), 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }),
    readBytes: (key) =>
      readFile(pathOf(key))
        .then((buf) => new Uint8Array(buf))
        .catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return null;
          throw error;
        }),
    writeText: (key, text) => write(key, text),
    writeBytes: (key, bytes) => write(key, bytes),
  };
}

function s3PullStore(bucket: Extract<Bucket, { kind: 's3' }>): PullStore {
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
  const fileOf = (key: string) => client.file(`${bucket.prefix}/${key}`);
  return {
    exists: (key) => fileOf(key).exists(),
    readText: async (key) => {
      const file = fileOf(key);
      return (await file.exists()) ? file.text() : null;
    },
    readBytes: async (key) => {
      const file = fileOf(key);
      return (await file.exists()) ? new Uint8Array(await file.bytes()) : null;
    },
    writeText: async (key, text, contentType = 'application/json') => {
      await fileOf(key).write(text, { type: contentType });
    },
    writeBytes: async (
      key,
      bytes,
      contentType = 'application/octet-stream'
    ) => {
      await fileOf(key).write(bytes, { type: contentType });
    },
  };
}

export interface PublishResult {
  manifest: WorkerDeploymentManifest;
  pointer: CurrentDeploymentPointer;
  bundleUploaded: boolean;
}

/** Publishes a complete deployment to the bucket in safe order:
 * 1. Content-addressed Git snapshot bundle (skipped when already uploaded).
 * 2. Immutable deployment manifest.
 * 3. Atomic current pointer (updated last so workers never see partial state).
 */
export async function publishDeployment(
  store: PullStore,
  spec: Omit<DeploymentSpec, 'bundleSha256'> & {
    bundleBytes: Uint8Array;
    bundleSha256?: string;
  },
  now = new Date()
): Promise<PublishResult> {
  const bundleSha256 = spec.bundleSha256 ?? sha256Hex(spec.bundleBytes);
  const bundleKey = bundleObjectKey(spec.revision);
  let bundleUploaded = false;
  const existingBundle = await store.readBytes(bundleKey);
  if (!existingBundle || sha256Hex(existingBundle) !== bundleSha256) {
    await store.writeBytes(
      bundleKey,
      spec.bundleBytes,
      'application/octet-stream'
    );
    bundleUploaded = true;
  }
  const manifest = buildDeploymentManifest({ ...spec, bundleSha256 }, now);
  const manifestKey = manifestObjectKey(manifest.id);
  const existingManifest = parseDeploymentManifest(
    await store.readText(manifestKey)
  );
  if (existingManifest?.id !== manifest.id) {
    await store.writeText(
      manifestKey,
      JSON.stringify(manifest, null, 2) + '\n',
      'application/json'
    );
  }
  const pointer: CurrentDeploymentPointer = {
    version: 1,
    deploymentId: manifest.id,
    revision: manifest.revision,
    publishedAt: manifest.publishedAt,
  };
  await store.writeText(
    CURRENT_DEPLOYMENT_OBJECT,
    JSON.stringify(pointer, null, 2) + '\n',
    'application/json'
  );
  return { manifest, pointer, bundleUploaded };
}

export const readCurrentPointer = async (
  store: PullStore
): Promise<CurrentDeploymentPointer | null> => {
  const text = await store.readText(CURRENT_DEPLOYMENT_OBJECT);
  const value = parseCurrentPointer(text);
  if (text !== null && !value)
    throw new Error('Invalid pull report in storage');
  return value;
};

export const readDeploymentManifest = async (
  store: PullStore,
  deploymentId: string
): Promise<WorkerDeploymentManifest | null> =>
  parseDeploymentManifest(
    await store.readText(manifestObjectKey(deploymentId))
  );

export const readWorkerStatus = async (
  store: PullStore,
  node: string
): Promise<WorkerPullStatus | null> => {
  const text = await store.readText(workerStatusObjectKey(node));
  const value = parseWorkerStatus(text);
  if (text !== null && !value)
    throw new Error('Invalid pull report in storage');
  return value;
};

export async function writeWorkerStatus(
  store: PullStore,
  status: WorkerPullStatus
): Promise<void> {
  await store.writeText(
    workerStatusObjectKey(status.node),
    JSON.stringify(status, null, 2) + '\n',
    'application/json'
  );
}

export interface WaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  canary?: string;
  onStatus?: (node: string, status: WorkerPullStatus) => void;
}

/** Waits for enrolled workers to pull and report convergence for deploymentId. */
export async function waitForWorkers(
  store: PullStore,
  deploymentId: string,
  nodes: string[],
  options: WaitOptions = {}
): Promise<Map<string, WorkerPullStatus | null>> {
  const results = new Map<string, WorkerPullStatus | null>(
    nodes.map((node) => [node, null])
  );
  const settled = new Set<string>();

  await pWaitFor(
    async () => {
      const pendingNodes = nodes.filter((node) => !settled.has(node));
      if (pendingNodes.length === 0) return true;
      const fetched = await Promise.all(
        pendingNodes.map(async (node) => ({
          node,
          status: await readWorkerStatus(store, node).catch(() => null),
        }))
      );
      let canaryFailed = false;
      for (const { node, status } of fetched) {
        if (
          status?.deploymentId === deploymentId &&
          !staleVerification(status.verifiedAt)
        ) {
          results.set(node, status);
          settled.add(node);
          options.onStatus?.(node, status);
          if (options.canary === node && !status.ok) canaryFailed = true;
        }
      }
      return canaryFailed || settled.size === nodes.length;
    },
    {
      interval: options.pollIntervalMs ?? 3_000,
      timeout: options.timeoutMs ?? 300_000,
    }
  ).catch(() => undefined);

  return results;
}
