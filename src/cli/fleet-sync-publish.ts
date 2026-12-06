import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fleet as canonicalDefinition } from '../fleet-config';
import { localCheckoutRevision } from '../machine/local-source';
import { defaultBranchHolds, sourceMismatchRemedy } from '../machine/source';
import { isRevision } from '../machine/state';
import { managerFailure } from '../manager-failure';
import { publicHubUrl } from '../monitoring/beszel';
import { packageInfo } from '../package-info';
import { publishDeployment, pullStore } from '../pull/store';
import { prepareBootstrap } from '../remote-bootstrap';
import { connection } from '../state/connection';
import { readParked } from '../state/workers';
import type { Check, Runner } from '../types';
import type { CommandOutcome } from './contracts';
import type { FleetSyncOptions } from './fleet-sync';
import { managerText, stdoutColor } from './fleet-sync-output';
import type { Settings } from './settings';

function fail(
  code: string,
  remedy: string,
  revision: string | null = null
): CommandOutcome {
  const report = managerFailure(canonicalDefinition, revision, code, remedy);
  return {
    exitCode: 1,
    data: report,
    text: managerText(report, { color: stdoutColor() }),
  };
}

async function resolvePublishRevision(
  options: FleetSyncOptions,
  settings: Settings,
  run: Runner
): Promise<string | null> {
  if (options.revision) return options.revision;
  const published = packageInfo().revision;
  if (isRevision(published)) return published;
  const head = await localCheckoutRevision(settings.workspace, run);
  return isRevision(head) ? head : null;
}

async function verifyAncestry(
  options: FleetSyncOptions,
  revision: string,
  root: string,
  run: Runner
): Promise<CommandOutcome | null> {
  if (options.allowUnmerged) return null;
  const ancestry = await defaultBranchHolds(root, revision, run);
  if (ancestry === 'merged') return null;
  const { repository } = canonicalDefinition.source;
  if (ancestry === 'mismatched')
    return fail(
      'FLEET_SOURCE_MISMATCH',
      sourceMismatchRemedy(repository),
      revision
    );
  return ancestry === 'unmerged'
    ? fail(
        'FLEET_REVISION_UNMERGED',
        `Revision ${revision} is not on the default branch of ${repository}. Merge it first, or pass --allow-unmerged.`,
        revision
      )
    : fail(
        'FLEET_REVISION_UNVERIFIED',
        `${repository} could not be fetched to verify whether its default branch holds ${revision}. Check network/Git access or pass --allow-unmerged.`,
        revision
      );
}

function readParkedIds(): string[] {
  try {
    return Object.keys(readParked());
  } catch {
    return [];
  }
}

function buildPublishOutcome(
  revision: string,
  published: { manifest: { id: string }; bundleUploaded: boolean }
): CommandOutcome {
  const check: Check = {
    id: 'deployment:publish',
    status: 'pass',
    summary: `Published immutable deployment ${published.manifest.id.slice(0, 12)} for revision ${revision.slice(0, 12)} to the bucket.`,
  };
  return {
    exitCode: 0,
    data: {
      version: 3 as const,
      command: 'converge' as const,
      execution: 'worker-pull' as const,
      ok: true,
      applied: true,
      desiredRevision: revision,
      published: {
        deploymentId: published.manifest.id,
        revision,
        bundleUploaded: published.bundleUploaded,
      },
      checks: [check],
      nodes: [],
      candidates: 0,
      dashboardUrl: publicHubUrl(),
    },
    text: `Published deployment ${published.manifest.id.slice(0, 12)} (revision ${revision.slice(0, 12)}). Manager (${canonicalDefinition.manager.id}) and workers will pull automatically.`,
  };
}

function publishSpec(
  options: FleetSyncOptions,
  revision: string,
  payload: { config: string; bundle: string; digest: string }
) {
  const canary =
    options.canary ??
    canonicalDefinition.canary ??
    canonicalDefinition.workers[0]?.id;
  return {
    revision,
    sourceRepository: canonicalDefinition.source.repository,
    config: payload.config,
    restartBusy: options.restartBusy !== false,
    allowMiseDowngrade: options.allowMiseDowngrade === true,
    parkedWorkers: readParkedIds(),
    managerId: canonicalDefinition.manager.id,
    ...(canary ? { canary } : {}),
    ...(options.node?.length ? { targetWorkers: options.node } : {}),
    bundleBytes: Buffer.from(payload.bundle, 'base64'),
    bundleSha256: payload.digest,
  };
}

/** Decoupled publish: runs on any machine (CI runner, laptop, or manager) with
 * fleet.json and bucket credentials. Publishes the immutable deployment bundle,
 * manifest and current pointer so the manager and all workers pull and converge
 * automatically.
 */
export async function publishOnlySync(
  options: FleetSyncOptions,
  settings: Settings,
  run: Runner
): Promise<CommandOutcome> {
  const store = pullStore(connection().bucket);
  const revision = await resolvePublishRevision(options, settings, run);
  if (!revision) {
    return fail(
      'FLEET_REVISION_REQUIRED',
      'No revision to publish. Run the published homelab package or pass --revision <40-char-sha>.'
    );
  }
  if (!store) {
    return fail(
      'DEPLOYMENT_BUCKET_NOT_CONFIGURED',
      'Configure a storage bucket under "state" in fleet.json and pass bucket credentials in the environment.',
      revision
    );
  }
  const workDir = mkdtempSync(join(tmpdir(), 'homelab-publish-'));
  try {
    const refused = await verifyAncestry(options, revision, workDir, run);
    if (refused) return refused;
    const payload = await prepareBootstrap(workDir, revision, run, {
      definition: canonicalDefinition,
      checkout: settings.workspace,
    });
    if (!payload?.config) {
      return fail(
        'FLEET_SOURCE_UNAVAILABLE',
        `Revision ${revision} could not be fetched from ${canonicalDefinition.source.repository}.`,
        revision
      );
    }
    const published = await publishDeployment(
      store,
      publishSpec(options, revision, {
        config: payload.config,
        bundle: payload.bundle,
        digest: payload.digest,
      })
    );
    return buildPublishOutcome(revision, published);
  } catch {
    return fail(
      'DEPLOYMENT_PUBLISH_FAILED',
      'Check bucket credentials and connectivity, then retry converge --publish-only.',
      revision
    );
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}
