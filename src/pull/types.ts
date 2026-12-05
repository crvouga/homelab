import { createHash } from 'node:crypto';
import { z } from 'zod';
import { cleanCheck, MAX_CONVERGENCE_CHECKS, validCheck } from '../protocol';
import type { Check } from '../types';

import policy from '../../ansible/ubuntu/policy.json';

export function staleVerification(
  verifiedAt: string,
  now = new Date()
): boolean {
  return (
    now.getTime() - Date.parse(verifiedAt) >
    2 * policy.pullAgent.driftCheckMinutes * 60_000
  );
}

export const DEPLOYMENTS_PREFIX = 'deployments';
export const CURRENT_DEPLOYMENT_OBJECT = `${DEPLOYMENTS_PREFIX}/current.json`;
export const BUNDLES_PREFIX = `${DEPLOYMENTS_PREFIX}/bundles`;
export const WORKERS_STATUS_PREFIX = 'workers';

const sha256Field = z.string().regex(/^[a-f0-9]{64}$/);
const revisionField = z.string().regex(/^[a-f0-9]{40}$/);
const nodeIdField = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const isoTimeField = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)));
const workerStateField = z.enum(['converged', 'failed', 'parked']);

export type WorkerPullState = z.infer<typeof workerStateField>;

export function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export function manifestObjectKey(deploymentId: string): string {
  return `${DEPLOYMENTS_PREFIX}/${deploymentId}.json`;
}

export function bundleObjectKey(revision: string): string {
  return `${BUNDLES_PREFIX}/${revision}.bundle`;
}

export function workerStatusObjectKey(node: string): string {
  return `${WORKERS_STATUS_PREFIX}/${node}/status.json`;
}

export interface DeploymentSpec {
  revision: string;
  sourceRepository: string;
  config: string;
  clientSettings?: string;
  restartBusy: boolean;
  allowMiseDowngrade: boolean;
  parkedWorkers: string[];
  canary?: string;
  targetWorkers?: string[];
  bundleSha256: string;
}

/** Deterministic deployment ID derived from the canonical desired state. */
export function computeDeploymentId(spec: DeploymentSpec): string {
  const configSha256 = sha256Hex(spec.config);
  const clientSettingsSha256 = spec.clientSettings
    ? sha256Hex(spec.clientSettings)
    : null;
  return sha256Hex(
    JSON.stringify({
      revision: spec.revision,
      sourceRepository: spec.sourceRepository,
      configSha256,
      clientSettingsSha256,
      restartBusy: spec.restartBusy,
      allowMiseDowngrade: spec.allowMiseDowngrade,
      parkedWorkers: [...spec.parkedWorkers].sort(),
      canary: spec.canary ?? null,
      targetWorkers: spec.targetWorkers ? [...spec.targetWorkers].sort() : null,
      bundleSha256: spec.bundleSha256,
    })
  );
}

const CurrentPointerSchema = z.object({
  version: z.literal(1),
  deploymentId: sha256Field,
  revision: revisionField,
  publishedAt: isoTimeField,
});

const DeploymentManifestSchema = z
  .object({
    version: z.literal(1),
    id: sha256Field,
    publishedAt: isoTimeField,
    revision: revisionField,
    sourceRepository: z.string().trim().min(1),
    config: z.string(),
    configSha256: sha256Field,
    clientSettings: z.string().optional(),
    clientSettingsSha256: sha256Field.optional(),
    restartBusy: z.boolean(),
    allowMiseDowngrade: z.boolean(),
    parkedWorkers: z.array(nodeIdField),
    canary: nodeIdField.optional(),
    targetWorkers: z.array(nodeIdField).optional(),
    bundleKey: z.string(),
    bundleSha256: sha256Field,
  })
  .refine((m) => sha256Hex(m.config) === m.configSha256)
  .refine((m) => m.bundleKey === bundleObjectKey(m.revision))
  .refine(
    (m) =>
      m.clientSettings === undefined ||
      (m.clientSettingsSha256 !== undefined &&
        sha256Hex(m.clientSettings) === m.clientSettingsSha256)
  )
  .refine(
    (m) =>
      m.id ===
      computeDeploymentId({
        revision: m.revision,
        sourceRepository: m.sourceRepository,
        config: m.config,
        ...(m.clientSettings !== undefined
          ? { clientSettings: m.clientSettings }
          : {}),
        restartBusy: m.restartBusy,
        allowMiseDowngrade: m.allowMiseDowngrade,
        parkedWorkers: m.parkedWorkers,
        ...(m.canary !== undefined ? { canary: m.canary } : {}),
        ...(m.targetWorkers !== undefined
          ? { targetWorkers: m.targetWorkers }
          : {}),
        bundleSha256: m.bundleSha256,
      })
  );

const CheckSchema = z.custom<Check>((value) => validCheck(value));

const WorkerStatusSchema = z.object({
  version: z.literal(1),
  node: nodeIdField,
  deploymentId: sha256Field,
  revision: revisionField,
  configSha256: sha256Field,
  status: workerStateField,
  ok: z.boolean(),
  verifiedAt: isoTimeField,
  durationMs: z.number().finite().nonnegative(),
  lastVerifiedDeploymentId: sha256Field.optional(),
  lastVerifiedRevision: revisionField.optional(),
  checks: z.array(CheckSchema).max(MAX_CONVERGENCE_CHECKS),
  failureCode: z.string().optional(),
});

const LocalPullStateSchema = z.object({
  version: z.literal(1),
  deploymentId: sha256Field,
  revision: revisionField,
  configSha256: sha256Field,
  verifiedAt: isoTimeField,
});

export type CurrentDeploymentPointer = z.infer<typeof CurrentPointerSchema>;
export type WorkerDeploymentManifest = z.infer<typeof DeploymentManifestSchema>;
export type WorkerPullStatus = z.infer<typeof WorkerStatusSchema>;
export type LocalPullState = z.infer<typeof LocalPullStateSchema>;

export function buildDeploymentManifest(
  spec: DeploymentSpec,
  now = new Date()
): WorkerDeploymentManifest {
  return {
    version: 1,
    id: computeDeploymentId(spec),
    publishedAt: now.toISOString(),
    revision: spec.revision,
    sourceRepository: spec.sourceRepository,
    config: spec.config,
    configSha256: sha256Hex(spec.config),
    ...(spec.clientSettings !== undefined
      ? {
          clientSettings: spec.clientSettings,
          clientSettingsSha256: sha256Hex(spec.clientSettings),
        }
      : {}),
    restartBusy: spec.restartBusy,
    allowMiseDowngrade: spec.allowMiseDowngrade,
    parkedWorkers: [...spec.parkedWorkers].sort(),
    ...(spec.canary ? { canary: spec.canary } : {}),
    ...(spec.targetWorkers?.length
      ? { targetWorkers: [...spec.targetWorkers].sort() }
      : {}),
    bundleKey: bundleObjectKey(spec.revision),
    bundleSha256: spec.bundleSha256,
  };
}

function parseJson<T>(schema: z.ZodType<T>, text: string | null): T | null {
  if (text === null) return null;
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const parseCurrentPointer = (
  text: string | null
): CurrentDeploymentPointer | null => parseJson(CurrentPointerSchema, text);

export const parseDeploymentManifest = (
  text: string | null
): WorkerDeploymentManifest | null => parseJson(DeploymentManifestSchema, text);

export function parseWorkerStatus(
  text: string | null
): WorkerPullStatus | null {
  const parsed = parseJson(WorkerStatusSchema, text);
  return parsed ? { ...parsed, checks: parsed.checks.map(cleanCheck) } : null;
}

export const parseLocalPullState = (
  text: string | null
): LocalPullState | null => parseJson(LocalPullStateSchema, text);
