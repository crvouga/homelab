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
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import writeFileAtomic from 'write-file-atomic';
import { z } from 'zod';
import { cleanCheck, MAX_CONVERGENCE_CHECKS, validCheck } from '../protocol';
import { blocking, type Check, type Runner } from '../types';
import {
  parseLocalPullState,
  sha256Hex,
  type FleetDeploymentManifest,
  type LocalPullState,
  type NodePullRole,
  type NodePullStatus,
} from './types';
import {
  readCurrentPointer,
  readDeploymentManifest,
  readNodeStatus,
  writeNodeStatus,
  type PullStore,
} from './store';

export const DEFAULT_DRIFT_CHECK_MS = 60 * 60 * 1000;

export interface ReconcileOptions {
  node: string;
  role?: NodePullRole;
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
  | { action: 'deferred-manager'; deploymentId: string; manager: string }
  | { action: 'deferred-canary'; deploymentId: string; canary: string }
  | { action: 'skipped-scope'; deploymentId: string }
  | { action: 'parked'; status: NodePullStatus }
  | { action: 'applied'; status: NodePullStatus };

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

async function atomicWriteFile(
  path: string,
  content: string | Uint8Array,
  mode = 0o600
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFileAtomic(
    path,
    typeof content === 'string' ? content : Buffer.from(content),
    { mode }
  );
}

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
    JSON.stringify(state, null, 2) + '\n',
    0o600
  );
}

async function isFastPathUpToDate(
  home: string,
  deploymentId: string,
  now: Date,
  driftCheckIntervalMs: number
): Promise<boolean> {
  const local = await readLocalState(home);
  if (!local || local.deploymentId !== deploymentId) return false;
  const ageMs = now.getTime() - Date.parse(local.verifiedAt);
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

async function installNodeConfig(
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
          'The published fleet configuration digest did not match its content. Republish with converge --publish-only.',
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
              'The copy of the fleet configuration on this machine (~/.config/homelab/fleet.json) was edited locally. Move the change to fleet.json in your fleet repository, delete ~/.config/homelab/fleet.json here, and let the pull agent converge.',
          },
        };
      }
    }
  }
  await atomicWriteFile(target, config, 0o600);
  await atomicWriteFile(recordPath, `${sent}\n`, 0o600);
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
  manifest: FleetDeploymentManifest
): Promise<{ checkout: string } | { failure: Check }> {
  const root = fleetRoot(options.home);
  const revisionsDir = join(root, 'revisions');
  const checkout = join(revisionsDir, manifest.revision);
  await mkdir(revisionsDir, { recursive: true, mode: 0o700 });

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
            'The approved revision bundle is missing from the bucket. Republish with converge --publish-only.',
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
            'The downloaded revision bundle failed SHA-256 verification. Republish with converge --publish-only.',
        },
      },
    };
  }

  const bundleFile = join(root, `pull-${randomUUID()}.bundle`);
  try {
    await writeFile(bundleFile, bytes, { mode: 0o600 });
    const failure = await unpackBundle(
      checkout,
      bundleFile,
      manifest.revision,
      options.run
    );
    return failure ? { failure } : { checkout };
  } finally {
    await unlink(bundleFile).catch(() => undefined);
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
  await symlink(join(revisionsDir, revision), tmpLink);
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
  manifest: FleetDeploymentManifest
): Promise<Check | null> {
  const { home, node, run, role = 'worker' } = options;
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
      ...(role === 'worker' ? ['--worker', '--node', node] : []),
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
            'The pinned toolchain did not converge during pull. Inspect the pull agent log and let the next run retry.',
        },
      };
    }
    await atomicWriteFile(readyFile, key, 0o600);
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
            'Frozen dependencies could not be installed for the pulled revision. Check network and disk space.',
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

async function isGateReady(
  store: PullStore,
  gateNode: string,
  deploymentId: string
): Promise<boolean> {
  const status = await readNodeStatus(store, gateNode);
  return status?.deploymentId === deploymentId && status.ok;
}

async function checkWorkerGates(
  options: ReconcileOptions,
  manifest: FleetDeploymentManifest,
  timing: RunTiming
): Promise<ReconcileOutcome | null> {
  if (manifest.parkedWorkers.includes(options.node)) {
    const status = buildStatus({
      node: options.node,
      role: 'worker',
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
    await writeNodeStatus(options.store, status);
    return { action: 'parked', status };
  }
  if (manifest.targetWorkers && !manifest.targetWorkers.includes(options.node))
    return { action: 'skipped-scope', deploymentId: manifest.id };
  if (
    manifest.managerId &&
    !(await isGateReady(options.store, manifest.managerId, manifest.id))
  ) {
    return {
      action: 'deferred-manager',
      deploymentId: manifest.id,
      manager: manifest.managerId,
    };
  }
  if (
    manifest.canary &&
    manifest.canary !== options.node &&
    !(await isGateReady(options.store, manifest.canary, manifest.id))
  ) {
    return {
      action: 'deferred-canary',
      deploymentId: manifest.id,
      canary: manifest.canary,
    };
  }
  return null;
}

function convergeCommand(
  role: NodePullRole,
  node: string,
  manifest: FleetDeploymentManifest
): { argv: string[]; input: string } {
  if (role === 'manager') {
    return {
      argv: [
        'mise',
        'exec',
        '--locked',
        'bun',
        '--',
        'bun',
        'src/manager-pull-apply.ts',
        manifest.revision,
      ],
      input: '',
    };
  }
  return {
    argv: [
      'mise',
      'exec',
      '--locked',
      'bun',
      '--',
      'bun',
      'src/node-converge.ts',
      node,
      manifest.revision,
      manifest.restartBusy ? 'restart-busy' : 'keep-turns',
    ],
    input: manifest.clientSettings
      ? Buffer.from(manifest.clientSettings, 'utf8').toString('base64')
      : '',
  };
}

async function runLocalConverge(
  options: ReconcileOptions,
  checkout: string,
  manifest: FleetDeploymentManifest,
  timing: RunTiming
): Promise<ReconcileOutcome> {
  const role: NodePullRole = options.role ?? 'worker';
  const { argv, input } = convergeCommand(role, options.node, manifest);
  const converge = await options.run(argv, {
    cwd: checkout,
    input,
    timeoutMs: 1_800_000,
  });
  const checks = parseConvergeOutput(converge.stdout) ?? [
    {
      id: 'worker:pull-sync',
      status: 'fail',
      summary: 'PULL_CONVERGE_FAILED',
      remedy: {
        action:
          'Local node convergence did not produce valid evidence. Inspect the pull agent log.',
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
    await writeLocalState(options.home, nextLocal);
  }
  const firstFail = checks.find(blocking);
  const status = buildStatus({
    node: options.node,
    role,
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
  await writeNodeStatus(options.store, status);
  return { action: 'applied', status };
}

async function applyManifest(
  options: ReconcileOptions,
  manifest: FleetDeploymentManifest,
  timing: RunTiming
): Promise<ReconcileOutcome> {
  const configError = await installNodeConfig(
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

/** Runs one pull reconciliation cycle on a manager or worker node. */
export async function reconcileNode(
  options: ReconcileOptions
): Promise<ReconcileOutcome> {
  const now = options.now ?? (() => new Date());
  const startedMs = now().getTime();
  const driftMs = options.driftCheckIntervalMs ?? DEFAULT_DRIFT_CHECK_MS;
  const pointer = await readCurrentPointer(options.store);
  if (!pointer) return { action: 'no-deployment' };

  const upToDate =
    !options.force &&
    (await isFastPathUpToDate(
      options.home,
      pointer.deploymentId,
      now(),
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
  const previous = await readLocalState(options.home);
  const timing: RunTiming = { startedMs, now, previous };
  if (!manifest || manifest.revision !== pointer.revision) {
    return reportInvalidManifest(options, pointer, timing);
  }
  const role: NodePullRole = options.role ?? 'worker';
  if (role === 'worker') {
    const gated = await checkWorkerGates(options, manifest, timing);
    if (gated) return gated;
  }
  return applyManifest(options, manifest, timing);
}

async function reportInvalidManifest(
  options: ReconcileOptions,
  pointer: { deploymentId: string; revision: string },
  timing: RunTiming
): Promise<ReconcileOutcome> {
  const finishedAt = timing.now();
  const status = buildStatus({
    node: options.node,
    role: options.role ?? 'worker',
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
            'The published deployment manifest is missing or corrupt in the bucket. Republish with converge --publish-only.',
        },
      },
    ],
    failureCode: 'PULL_MANIFEST_INVALID',
  });
  await writeNodeStatus(options.store, status);
  return { action: 'applied', status };
}

async function finishFailure(
  options: ReconcileOptions,
  manifest: FleetDeploymentManifest,
  timing: RunTiming,
  checks: Check[]
): Promise<ReconcileOutcome> {
  const finishedAt = timing.now();
  const firstFail = checks.find(blocking);
  const status = buildStatus({
    node: options.node,
    role: options.role ?? 'worker',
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
  await writeNodeStatus(options.store, status);
  return { action: 'applied', status };
}

function buildStatus(input: {
  node: string;
  role: NodePullRole;
  deploymentId: string;
  revision: string;
  configSha256: string;
  status: NodePullStatus['status'];
  ok: boolean;
  now: Date;
  durationMs: number;
  previous: LocalPullState | null;
  checks: Check[];
  failureCode?: string;
}): NodePullStatus {
  return {
    version: 1,
    node: input.node,
    role: input.role,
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
