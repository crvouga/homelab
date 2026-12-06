import { mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pWaitFor from 'p-wait-for';
import writeFileAtomic from 'write-file-atomic';
import type { Bucket } from '../state/bucket';
import {
  buildDeploymentManifest,
  bundleObjectKey,
  CURRENT_DEPLOYMENT_OBJECT,
  manifestObjectKey,
  nodeStatusObjectKey,
  parseCurrentPointer,
  parseDeploymentManifest,
  parseNodeStatus,
  sha256Hex,
  type CurrentDeploymentPointer,
  type DeploymentSpec,
  type FleetDeploymentManifest,
  type NodePullStatus,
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
  const write = async (key: string, data: string | Uint8Array) => {
    const dest = pathOf(key);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await writeFileAtomic(
      dest,
      typeof data === 'string' ? data : Buffer.from(data),
      { mode: 0o600 }
    );
  };
  return {
    exists: async (key) =>
      stat(pathOf(key))
        .then((info) => info.isFile())
        .catch(() => false),
    readText: (key) => readFile(pathOf(key), 'utf8').catch(() => null),
    readBytes: (key) =>
      readFile(pathOf(key))
        .then((buf) => new Uint8Array(buf))
        .catch(() => null),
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
  manifest: FleetDeploymentManifest;
  pointer: CurrentDeploymentPointer;
  bundleUploaded: boolean;
}

/** Publishes a complete deployment to the bucket in safe order:
 * 1. Content-addressed Git snapshot bundle (skipped when already uploaded).
 * 2. Immutable deployment manifest.
 * 3. Atomic current pointer (updated last so nodes never see partial state).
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
  if (!(await store.exists(bundleKey))) {
    await store.writeBytes(
      bundleKey,
      spec.bundleBytes,
      'application/octet-stream'
    );
    bundleUploaded = true;
  }
  const manifest = buildDeploymentManifest({ ...spec, bundleSha256 }, now);
  const manifestKey = manifestObjectKey(manifest.id);
  if (!(await store.exists(manifestKey))) {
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
): Promise<CurrentDeploymentPointer | null> =>
  parseCurrentPointer(await store.readText(CURRENT_DEPLOYMENT_OBJECT));

export const readDeploymentManifest = async (
  store: PullStore,
  deploymentId: string
): Promise<FleetDeploymentManifest | null> =>
  parseDeploymentManifest(
    await store.readText(manifestObjectKey(deploymentId))
  );

export const readNodeStatus = async (
  store: PullStore,
  node: string
): Promise<NodePullStatus | null> =>
  parseNodeStatus(await store.readText(nodeStatusObjectKey(node)));

export async function writeNodeStatus(
  store: PullStore,
  status: NodePullStatus
): Promise<void> {
  await store.writeText(
    nodeStatusObjectKey(status.node),
    JSON.stringify(status, null, 2) + '\n',
    'application/json'
  );
}

export interface WaitOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  gateNodes?: string[];
  onStatus?: (node: string, status: NodePullStatus) => void;
}

/** Waits for enrolled nodes (manager and/or workers) to pull and report
 * convergence for deploymentId. Stops early if a gate node (manager or canary)
 * reports failure.
 */
export async function waitForNodes(
  store: PullStore,
  deploymentId: string,
  nodes: string[],
  options: WaitOptions = {}
): Promise<Map<string, NodePullStatus | null>> {
  const results = new Map<string, NodePullStatus | null>(
    nodes.map((node) => [node, null])
  );
  const settled = new Set<string>();
  const gates = new Set(options.gateNodes ?? []);

  await pWaitFor(
    async () => {
      const pendingNodes = nodes.filter((node) => !settled.has(node));
      if (pendingNodes.length === 0) return true;
      const fetched = await Promise.all(
        pendingNodes.map(async (node) => ({
          node,
          status: await readNodeStatus(store, node).catch(() => null),
        }))
      );
      let gateFailed = false;
      for (const { node, status } of fetched) {
        if (status?.deploymentId === deploymentId) {
          results.set(node, status);
          settled.add(node);
          options.onStatus?.(node, status);
          if (gates.has(node) && !status.ok) gateFailed = true;
        }
      }
      return gateFailed || settled.size === nodes.length;
    },
    {
      interval: options.pollIntervalMs ?? 3_000,
      timeout: options.timeoutMs ?? 300_000,
    }
  ).catch(() => undefined);

  return results;
}
