import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteFile } from './atomic-write';
import { z } from 'zod';
import { cleanCheck, MAX_CONVERGENCE_CHECKS, validCheck } from '../protocol';
import { blocking, type Check, type Runner } from '../types';
import {
  parseLocalPullState,
  staleVerification,
  sha256Hex,
  type LocalPullState,
  type WorkerDeploymentManifest,
  type WorkerPullStatus,
} from './types';
import {
  readCurrentPointer,
  readDeploymentManifest,
  readWorkerStatus,
  writeWorkerStatus,
  type PullStore,
} from './store';

export const DEFAULT_DRIFT_CHECK_MS = 60 * 60 * 1000;

export interface ReconcileOptions {
  node: string;
  home: string;
  store: PullStore;
  run: Runner;
  now?: () => Date;
  driftCheckIntervalMs?: number;
  force?: boolean;
}

export type ReconcileOutcome =
  | { action: 'no-deployment' }
  | { action: 'up-to-date'; deploymentId: string; revision: string }
  | { action: 'deferred-canary'; deploymentId: string; canary: string }
  | { action: 'skipped-scope'; deploymentId: string }
  | { action: 'parked'; status: WorkerPullStatus }
  | { action: 'applied'; status: WorkerPullStatus };

interface RunTiming {
  startedMs: number;
  now: () => Date;
  previous: LocalPullState | null;
}

const fleetRoot = (home: string): string =>
  join(home, '.local/share/personal/fleet');
const pullStatePath = (home: string): string =>
  join(fleetRoot(home), 'pull-state.json');
const configDir = (home: string): string => join(home, '.config/homelab');

async function readLocalState(home: string): Promise<LocalPullState | null> {
  const text = await readFile(pullStatePath(home), 'utf8').catch(() => null);
  return parseLocalPullState(text);
}

async function writeLocalState(
  home: string,
  state: LocalPullState
): Promise<void> {
  await atomicWriteFile(
    pullStatePath(home),
    JSON.stringify(state, null, 2) + '\n'
  );
}

async function isFastPathUpToDate(
  home: string,
  deploymentId: string,
  timing: RunTiming,
  driftCheckIntervalMs: number
): Promise<boolean> {
  const local = timing.previous;
  if (!local || local.deploymentId !== deploymentId) return false;
  const ageMs = timing.startedMs - Date.parse(local.verifiedAt);
  if (Number.isNaN(ageMs) || ageMs < 0 || ageMs >= driftCheckIntervalMs)
    return false;
  const currentConfig = await readFile(
    join(configDir(home), 'fleet.json'),
    'utf8'
  ).catch(() => null);
  return (
    currentConfig !== null && sha256Hex(currentConfig) === local.configSha256
  );
}

async function installWorkerConfig(
  home: string,
  config: string,
  expectedSha256: string
): Promise<Check | null> {
  const dir = configDir(home);
  const target = join(dir, 'fleet.json');
  const recordPath = join(dir, 'fleet.json.sha256');
  const sent = sha256Hex(config);
  if (sent !== expectedSha256)
    return {
      id: 'worker:pull-sync',
      status: 'fail',
      summary: 'PULL_CONFIG_DIGEST_MISMATCH',
      remedy: {
        action:
          'The published fleet configuration digest did not match its content. Re-publish with converge on the manager.',
      },
    };
  if (existsSync(target) && existsSync(recordPath)) {
    const heldText = await readFile(target, 'utf8').catch(() => null);
    const recorded = (
      await readFile(recordPath, 'utf8').catch(() => '')
    ).trim();
    if (heldText !== null) {
      const held = sha256Hex(heldText);
      if (held !== sent && held !== recorded) {
        return {
          id: 'worker:pull-sync',
          status: 'fail',
          summary: 'FLEET_CONFIGURATION_COPY_CHANGED',
          remedy: {
            action:
              'The copy of the fleet configuration on this worker (~/.config/homelab/fleet.json) was edited locally. Move the change to fleet.json on the manager, delete ~/.config/homelab/fleet.json on this worker, and let the pull agent converge.',
          },
        };
      }
    }
  }
  await atomicWriteFile(target, config);
  await atomicWriteFile(recordPath, `${sent}\n`);
  return null;
}

function checkoutFailure(summary: string): Check {
  return {
    id: 'worker:pull-sync',
    status: 'fail',
    summary,
    remedy: {
      action:
        'Inspect the fleet-owned checkout under ~/.local/share/personal/fleet/revisions and remove any corrupted directory so the next pull rebuilds it.',
    },
  };
}

async function isCleanCheckout(
  checkout: string,
  revision: string,
  run: Runner
): Promise<boolean> {
  if (!existsSync(join(checkout, '.git'))) return false;
  const info = await lstat(checkout).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isDirectory()) return false;
  const head = await run(['git', '-C', checkout, 'rev-parse', 'HEAD'], {
    timeoutMs: 15_000,
  });
  if (!head.ok || head.stdout.trim() !== revision) return false;
  const status = await run(['git', '-C', checkout, 'status', '--porcelain'], {
    timeoutMs: 15_000,
  });
  return status.ok && status.stdout.trim() === '';
}

async function unpackBundle(
  checkout: string,
  bundleFile: string,
  revision: string,
  run: Runner
): Promise<Check | null> {
  await mkdir(checkout, { recursive: true, mode: 0o700 });
  if (!existsSync(join(checkout, '.git'))) {
    const init = await run(['git', '-C', checkout, 'init', '-q'], {
      timeoutMs: 30_000,
    });
    if (!init.ok) return checkoutFailure('PULL_GIT_INIT_FAILED');
  }
  await writeFile(join(checkout, '.git/shallow'), `${revision}\n`, 'utf8');
  const fetched = await run(
    ['git', '-C', checkout, 'fetch', '--no-tags', bundleFile, revision],
    { timeoutMs: 120_000 }
  );
  if (!fetched.ok) return checkoutFailure('PULL_GIT_FETCH_FAILED');
  const checkedOut = await run(
    ['git', '-C', checkout, 'checkout', '--force', '--detach', revision],
    { timeoutMs: 60_000 }
  );
  if (!checkedOut.ok) return checkoutFailure('PULL_GIT_CHECKOUT_FAILED');
  if (!(await isCleanCheckout(checkout, revision, run)))
    return checkoutFailure('SOURCE_CHECKOUT_CONFLICT');
  return null;
}

async function ensureRevisionCheckout(
  options: ReconcileOptions,
  manifest: WorkerDeploymentManifest
): Promise<{ checkout: string } | { failure: Check }> {
  const root = fleetRoot(options.home);
  const revisionsDir = join(root, 'revisions');
  const checkout = join(revisionsDir, manifest.revision);
  await mkdir(revisionsDir, { recursive: true, mode: 0o700 });

  const revisionsInfo = await lstat(revisionsDir).catch(() => null);
  if (revisionsInfo?.isSymbolicLink()) {
    return { failure: checkoutFailure('SOURCE_CHECKOUT_CONFLICT') };
  }
  const checkoutInfo = await lstat(checkout).catch(() => null);
  if (checkoutInfo?.isSymbolicLink()) {
    return { failure: checkoutFailure('SOURCE_CHECKOUT_CONFLICT') };
  }

  if (await isCleanCheckout(checkout, manifest.revision, options.run))
    return { checkout };

  const bytes = await options.store.readBytes(manifest.bundleKey);
  if (!bytes) {
    return {
      failure: {
        id: 'worker:pull-sync',
        status: 'fail',
        summary: 'PULL_BUNDLE_MISSING',
        remedy: {
          action:
            'The approved revision bundle is missing from the bucket. Run converge on the manager to republish it.',
        },
      },
    };
  }
  if (sha256Hex(bytes) !== manifest.bundleSha256) {
    return {
      failure: {
        id: 'worker:pull-sync',
        status: 'fail',
        summary: 'PULL_BUNDLE_DIGEST_MISMATCH',
        remedy: {
          action:
            'The downloaded revision bundle failed SHA-256 verification. Run converge on the manager to republish it.',
        },
      },
    };
  }

  const bundleFile = join(root, `pull-${randomUUID()}.bundle`);
  const staging = join(
    revisionsDir,
    `.unpack-${manifest.revision}-${randomUUID()}`
  );
  try {
    await writeFile(bundleFile, bytes, { mode: 0o600 });
    const failure = await unpackBundle(
      staging,
      bundleFile,
      manifest.revision,
      options.run
    );
    if (failure) return { failure };
    await rm(checkout, { recursive: true, force: true });
    await rename(staging, checkout);
    return { checkout };
  } finally {
    await unlink(bundleFile).catch(() => undefined);
    await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function switchCurrentAndPrune(
  home: string,
  revision: string
): Promise<void> {
  const root = fleetRoot(home);
  const revisionsDir = join(root, 'revisions');
  const link = join(root, 'current');
  const tmpLink = join(root, `current.${randomUUID()}.tmp`);
  await symlink(join('revisions', revision), tmpLink);
  await rename(tmpLink, link);

  const entries = await readdir(revisionsDir).catch(() => []);
  const dated = await Promise.all(
    entries
      .filter((name) => /^[a-f0-9]{40}$/.test(name) && name !== revision)
      .map(async (name) => ({
        name,
        mtime:
          (await lstat(join(revisionsDir, name)).catch(() => null))?.mtimeMs ??
          0,
      }))
  );
  dated.sort((a, b) => b.mtime - a.mtime);
  for (const old of dated.slice(1)) {
    await rm(join(revisionsDir, old.name), {
      recursive: true,
      force: true,
    }).catch(() => undefined);
  }
}

async function ensureToolchain(
  options: ReconcileOptions,
  checkout: string,
  manifest: WorkerDeploymentManifest
): Promise<Check | null> {
  const { home, node, run } = options;
  const root = fleetRoot(home);
  const readyFile = join(root, 'toolchain-ready');
  const statusFile = join(root, 'toolchain-status.json');
  const keyResult = await run(
    [
      'git',
      '-C',
      checkout,
      'rev-parse',
      'HEAD:mise.toml',
      'HEAD:mise.lock',
      'HEAD:.mise',
      'HEAD:bun.lock',
      'HEAD:package.json',
      'HEAD:bootstrap',
    ],
    { timeoutMs: 15_000 }
  );
  const key =
    (keyResult.ok
      ? keyResult.stdout.trim().replace(/\s+/g, ' ')
      : manifest.revision) + manifest.configSha256;
  const previousKey = await readFile(readyFile, 'utf8').catch(() => '');
  const warm = !manifest.allowMiseDowngrade && previousKey === key;

  if (!warm) {
    const args = [
      'bash',
      'bootstrap/bootstrap.sh',
      '--worker',
      '--node',
      node,
      '--non-interactive',
      '--status-file',
      statusFile,
      ...(manifest.allowMiseDowngrade ? ['--allow-mise-downgrade'] : []),
    ];
    const boot = await run(args, { cwd: checkout, timeoutMs: 1_800_000 });
    if (!boot.ok) {
      return {
        id: 'worker:pull-sync',
        status: 'fail',
        summary: 'TOOLCHAIN_CONVERGENCE_FAILED',
        remedy: {
          action:
            'The pinned toolchain did not converge during pull. Inspect the worker pull journal (journalctl -u homelab-worker-pull) and let the next run retry.',
        },
      };
    }
    await atomicWriteFile(readyFile, key);
    return null;
  }
  if (!existsSync(join(checkout, 'node_modules'))) {
    const install = await run(
      [
        'mise',
        'exec',
        '--locked',
        'bun',
        '--',
        'bun',
        'install',
        '--frozen-lockfile',
      ],
      { cwd: checkout, timeoutMs: 1_800_000 }
    );
    if (!install.ok) {
      return {
        id: 'worker:pull-sync',
        status: 'fail',
        summary: 'TOOLCHAIN_FROZEN_DEPENDENCIES_FAILED',
        remedy: {
          action:
            'Frozen dependencies could not be installed for the pulled revision. Check network and disk space on the worker.',
        },
      };
    }
  }
  return null;
}

const ConvergeOutputSchema = z.object({
  version: z.literal(1),
  checks: z
    .array(z.custom<Check>((value) => validCheck(value)))
    .min(1)
    .max(MAX_CONVERGENCE_CHECKS),
});

function parseConvergeOutput(stdout: string): Check[] | null {
  try {
    const parsed = ConvergeOutputSchema.safeParse(JSON.parse(stdout));
    return parsed.success ? parsed.data.checks.map(cleanCheck) : null;
  } catch {
    return null;
  }
}

async function checkGates(
  options: ReconcileOptions,
  manifest: WorkerDeploymentManifest,
  timing: RunTiming
): Promise<ReconcileOutcome | null> {
  if (manifest.parkedWorkers.includes(options.node)) {
    const status = buildStatus({
      node: options.node,
      deploymentId: manifest.id,
      revision: manifest.revision,
      configSha256: manifest.configSha256,
      status: 'parked',
      ok: true,
      now: timing.now(),
      durationMs: Math.max(0, timing.now().getTime() - timing.startedMs),
      previous: timing.previous,
      checks: [
        {
          id: 'worker:pull-sync',
          status: 'skip',
          summary:
            'Worker is parked in the published deployment; skipping pull.',
        },
      ],
    });
    await writeWorkerStatus(options.store, status);
    return { action: 'parked', status };
  }
  if (manifest.targetWorkers && !manifest.targetWorkers.includes(options.node))
    return { action: 'skipped-scope', deploymentId: manifest.id };
  if (manifest.canary && manifest.canary !== options.node) {
    const canaryStatus = await readWorkerStatus(
      options.store,
      manifest.canary
    ).catch(() => null);
    const canaryReady =
      canaryStatus?.deploymentId === manifest.id &&
      canaryStatus.status === 'converged' &&
      canaryStatus.ok &&
      !staleVerification(canaryStatus.verifiedAt, timing.now());
    if (!canaryReady) {
      return {
        action: 'deferred-canary',
        deploymentId: manifest.id,
        canary: manifest.canary,
      };
    }
  }
  return null;
}

async function runLocalConverge(
  options: ReconcileOptions,
  checkout: string,
  manifest: WorkerDeploymentManifest,
  timing: RunTiming
): Promise<ReconcileOutcome> {
  const converge = await options.run(
    [
      'mise',
      'exec',
      '--locked',
      'bun',
      '--',
      'bun',
      'src/node-converge.ts',
      options.node,
      manifest.revision,
      manifest.restartBusy ? 'restart-busy' : 'keep-turns',
    ],
    {
      cwd: checkout,
      input: manifest.clientSettings
        ? Buffer.from(manifest.clientSettings, 'utf8').toString('base64')
        : '',
      timeoutMs: 1_800_000,
    }
  );
  const checks = parseConvergeOutput(converge.stdout) ?? [
    {
      id: 'worker:pull-sync',
      status: 'fail',
      summary: 'PULL_CONVERGE_FAILED',
      remedy: {
        action:
          'Local node convergence did not produce valid evidence. Inspect journalctl -u homelab-worker-pull on the worker.',
      },
    },
  ];
  const ok = converge.ok && !checks.some(blocking);
  const finishedAt = timing.now();
  const nextLocal: LocalPullState | null = ok
    ? {
        version: 1,
        deploymentId: manifest.id,
        revision: manifest.revision,
        configSha256: manifest.configSha256,
        verifiedAt: finishedAt.toISOString(),
      }
    : timing.previous;
  if (ok && nextLocal) {
    await switchCurrentAndPrune(options.home, manifest.revision);
  }
  const firstFail = checks.find(blocking);
  const status = buildStatus({
    node: options.node,
    deploymentId: manifest.id,
    revision: manifest.revision,
    configSha256: manifest.configSha256,
    status: ok ? 'converged' : 'failed',
    ok,
    now: finishedAt,
    durationMs: Math.max(0, finishedAt.getTime() - timing.startedMs),
    previous: nextLocal,
    checks,
    ...(firstFail ? { failureCode: firstFail.summary } : {}),
  });
  await writeWorkerStatus(options.store, status);
  if (ok && nextLocal) {
    await writeLocalState(options.home, nextLocal);
  }
  return { action: 'applied', status };
}

async function applyManifest(
  options: ReconcileOptions,
  manifest: WorkerDeploymentManifest,
  timing: RunTiming
): Promise<ReconcileOutcome> {
  const configError = await installWorkerConfig(
    options.home,
    manifest.config,
    manifest.configSha256
  );
  if (configError)
    return finishFailure(options, manifest, timing, [configError]);

  const fetched = await ensureRevisionCheckout(options, manifest);
  if ('failure' in fetched)
    return finishFailure(options, manifest, timing, [fetched.failure]);

  const toolchainError = await ensureToolchain(
    options,
    fetched.checkout,
    manifest
  );
  if (toolchainError)
    return finishFailure(options, manifest, timing, [toolchainError]);

  return runLocalConverge(options, fetched.checkout, manifest, timing);
}

/** Runs one pull reconciliation cycle on a worker. */
export async function reconcileWorker(
  options: ReconcileOptions
): Promise<ReconcileOutcome> {
  const now = options.now ?? (() => new Date());
  const startedMs = now().getTime();
  const driftMs = options.driftCheckIntervalMs ?? DEFAULT_DRIFT_CHECK_MS;
  const pointer = await readCurrentPointer(options.store);
  if (!pointer) return { action: 'no-deployment' };

  const timing = {
    startedMs,
    now,
    previous: await readLocalState(options.home),
  };
  const upToDate =
    !options.force &&
    (await isFastPathUpToDate(
      options.home,
      pointer.deploymentId,
      timing,
      driftMs
    ));
  if (upToDate) {
    return {
      action: 'up-to-date',
      deploymentId: pointer.deploymentId,
      revision: pointer.revision,
    };
  }

  const manifest = await readDeploymentManifest(
    options.store,
    pointer.deploymentId
  );
  if (!manifest || manifest.revision !== pointer.revision) {
    return reportInvalidManifest(options, pointer, timing);
  }
  const gated = await checkGates(options, manifest, timing);
  return gated ?? applyManifest(options, manifest, timing);
}

async function reportInvalidManifest(
  options: ReconcileOptions,
  pointer: { deploymentId: string; revision: string },
  timing: RunTiming
): Promise<ReconcileOutcome> {
  const finishedAt = timing.now();
  const status = buildStatus({
    node: options.node,
    deploymentId: pointer.deploymentId,
    revision: pointer.revision,
    configSha256: timing.previous?.configSha256 ?? sha256Hex(''),
    status: 'failed',
    ok: false,
    now: finishedAt,
    durationMs: Math.max(0, finishedAt.getTime() - timing.startedMs),
    previous: timing.previous,
    checks: [
      {
        id: 'worker:pull-sync',
        status: 'fail',
        summary: 'PULL_MANIFEST_INVALID',
        remedy: {
          action:
            'The published deployment manifest is missing or corrupt in the bucket. Republish with converge on the manager.',
        },
      },
    ],
    failureCode: 'PULL_MANIFEST_INVALID',
  });
  await writeWorkerStatus(options.store, status);
  return { action: 'applied', status };
}

async function finishFailure(
  options: ReconcileOptions,
  manifest: WorkerDeploymentManifest,
  timing: RunTiming,
  checks: Check[]
): Promise<ReconcileOutcome> {
  const finishedAt = timing.now();
  const firstFail = checks.find(blocking);
  const status = buildStatus({
    node: options.node,
    deploymentId: manifest.id,
    revision: manifest.revision,
    configSha256: manifest.configSha256,
    status: 'failed',
    ok: false,
    now: finishedAt,
    durationMs: Math.max(0, finishedAt.getTime() - timing.startedMs),
    previous: timing.previous,
    checks,
    ...(firstFail ? { failureCode: firstFail.summary } : {}),
  });
  await writeWorkerStatus(options.store, status);
  return { action: 'applied', status };
}

function buildStatus(input: {
  node: string;
  deploymentId: string;
  revision: string;
  configSha256: string;
  status: WorkerPullStatus['status'];
  ok: boolean;
  now: Date;
  durationMs: number;
  previous: LocalPullState | null;
  checks: Check[];
  failureCode?: string;
}): WorkerPullStatus {
  return {
    version: 1,
    node: input.node,
    deploymentId: input.deploymentId,
    revision: input.revision,
    configSha256: input.configSha256,
    status: input.status,
    ok: input.ok,
    verifiedAt: input.now.toISOString(),
    durationMs: input.durationMs,
    ...(input.previous
      ? {
          lastVerifiedDeploymentId: input.previous.deploymentId,
          lastVerifiedRevision: input.previous.revision,
        }
      : {}),
    checks: input.checks,
    ...(input.failureCode ? { failureCode: input.failureCode } : {}),
  };
}
