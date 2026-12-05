import { staleVerification } from '../pull/types';
import { sshArgs } from '../ssh';
import { sshConnectivity } from '../ssh-health';
import { managerCustomizations } from '../state/t3-customizations';
import { managerClientSettings } from '../state/t3-client-settings';
import { clientFailure } from '../t3/client-settings';
import { measureParity } from '../version-parity';
import { meshChecks } from '../t3/mesh';
import { authorizeFirstPairing } from './fleet-sync-pairing';
import { createHash } from 'node:crypto';
import { previewSuperWorkspaces } from '../ide/super';
import { remoteMeshChecks } from '../ide/remote-sync';
import { stateContext } from '../state/sync';
import { connection } from '../state/connection';
import {
  publishDeployment,
  pullStore,
  readWorkerStatus,
  waitForWorkers,
  writeWorkerStatus,
  type PullStore,
} from '../pull/store';
import type { WorkerDeploymentManifest, WorkerPullStatus } from '../pull/types';
import { serializeWorkerBucket } from '../pull/worker-bucket';
import { IDES } from '../ide';
import { enabled, workerChecks } from '../ide/orchestrate';
import { idesOf } from '../ide/definition';
import { pairIfRequested, rememberEnvironment } from '../t3/pairing';
import { managerT3 } from '../t3/peer-link';
import { recoverGithub } from './fleet-sync-github';
import { authorizePrivilege } from './fleet-sync-privilege';
import { authorizeVault } from './fleet-sync-vault';
import { managerFailure } from '../manager-failure';
import { managerText, stdoutColor } from './fleet-sync-output';
import {
  commitDate,
  releaseIdentity,
  type ReleaseIdentity,
} from '../package-info';
import { syncProgress, type SyncProgress } from './fleet-sync-progress';
import { saveReport } from './fleet-sync-report';
import { synchronizeMonitoring } from './fleet-sync-monitoring';
import { convergeManager } from './fleet-sync-manager';
import { FleetUsageError } from '../errors';
import { selectNodes } from '../config';
import { loadRoster } from './roster';
import { enrolledRoster } from '../enrolled-roster';
import { changeWorkers, readParked, readWorkerStates } from '../state/workers';
import { withoutParked } from '../worker-parking';
import { reconcileRecords } from './fleet-sync-records';
import type { FleetDefinition } from '../definition';
import { fleet as definition } from '../fleet-config';
import { synchronizeManager } from '../manager-sync';
import { inspectBootstrap } from '../manager-sync';
import {
  prepareBootstrap,
  bootstrapRemote,
  readsTailnetKey,
  type BootstrapPayload,
} from '../remote-bootstrap';
import { secret } from '../fleet-config';
import { fleetTailnetControl, type TailnetControl } from '../tailnet-control';
import { discoverTailnet, type TailnetComputer } from '../tailscale';
import { deployWorker } from './fleet-sync-worker';
import { packagePlaybook } from '../platform/ansible';
import { machineRoot } from './fleet-sync';
import { allowsMiseDowngrade } from './fleet-sync-mise';
import {
  blocking,
  type Check,
  type FleetNode,
  type NodeReport,
  type Runner,
} from '../types';
import { diagnostic } from '../diagnostics';
import type {
  DeployNode,
  ManagerReport,
  WorkerDeployment,
} from '../manager-sync';
import type { FleetSyncOptions } from './fleet-sync';
import type { Settings } from './settings';
import type { CommandOutcome } from './contracts';

/** `settle` runs once the fleet's result is known and before it is reported:
 * it records the result and returns the check that says so.
 */
export async function selected(
  options: FleetSyncOptions,
  settings: Settings,
  run: Runner,
  settle?: (report: ManagerReport) => Promise<Check>
): Promise<CommandOutcome> {
  if (!options.revision)
    throw new FleetUsageError('An approved source revision is required.');
  const canonical = definition;
  // Workers whose record disappeared are retired first (planned in a
  // preview), so they are no longer in the roster.
  const records = await reconcileRecords(canonical, settings.config, run, {
    apply: Boolean(options.apply),
  });
  let roster;
  try {
    const declared = new Set(canonical.workers.map((worker) => worker.id));
    const loaded = await loadRoster(settings.config);
    roster = enrolledRoster(canonical, {
      ...loaded,
      nodes: loaded.nodes.filter(
        (node) =>
          declared.has(node.id) ||
          readWorkerStates().workers[node.id]?.origin !== 'records'
      ),
    });
  } catch {
    return enrollmentRequired(canonical, options.revision);
  }
  // A parked worker is not contacted and never the canary.
  const active = withoutParked(
    scopeDefinition(canonical, options.node),
    selectNodes(roster, options.node ?? []),
    readParked(),
    new Date()
  );
  const { nodes, definition: scoped } = active;
  const notes = [...records, ...active.checks];
  const ui = interfaceOptions(options);
  const release = releaseIdentity();
  ui.progress.open(release);
  const planFingerprint = createHash('sha256')
    .update(
      JSON.stringify({ revision: options.revision, definition: scoped, nodes })
    )
    .digest('hex');
  if (
    options.expectedPlanFingerprint &&
    options.expectedPlanFingerprint !== planFingerprint
  )
    return failed(
      managerFailure(
        scoped,
        options.revision,
        'FLEET_PLAN_STALE',
        'Manager connection bindings or target policy changed after approval. Inspect a fresh plan and approve it; no source preparation or node mutation occurred.'
      )
    );
  const bucket = connection().bucket;
  const store = pullStore(bucket);
  const payload = await preparePayload(options, settings, canonical, {
    run,
    bucket,
  });
  let publishedManifest: WorkerDeploymentManifest | null = null;
  const started = Date.now();
  const report = await synchronizeManager(
    {
      definition: scoped,
      nodes,
      revision: options.revision,
      apply: Boolean(options.apply),
      ...canary(canonical, options),
      ...serial(options, canonical),
      progress: (node, phase) => ui.progress.step(node, phase),
      finished: (node) => ui.progress.finished(node),
      manager: async () => {
        const result = await convergeManager(
          canonical,
          {
            revision: options.revision!,
            apply: Boolean(options.apply),
            workspace: settings.workspace,
            progress: (step) =>
              ui.progress.step(canonical.manager.id, `Manager: ${step}`),
          },
          run
        );
        if (
          payload &&
          idesOf(canonical).includes('t3') &&
          result.checks.some(
            (check) =>
              check.id === 'manager:identity' && check.status === 'pass'
          ) &&
          payload.script.includes('read -r client_preferences')
        ) {
          try {
            const context = stateContext(run);
            const settings = await managerClientSettings(context);
            payload.clientSettings = payload.script.includes(
              't3-customizations-v1'
            )
              ? JSON.stringify([settings, await managerCustomizations(context)])
              : settings;
            result.checks.push({
              id: 't3:client-settings',
              status: 'pass',
              summary:
                'Captured the manager’s desktop preferences for this sync.',
            });
          } catch {
            result.checks.push(clientFailure());
          }
        }
        if (shouldPublishDeployment(options, payload, result.checks)) {
          const pub = await publishForWorkers(store, canonical, {
            options,
            payload: payload!,
            scoped,
          });
          publishedManifest = pub.manifest;
          notes.push(pub.check);
        }
        return result;
      },
    },
    run,
    deployWithMonitoring(payload, canonical, run, {
      ...ui,
      workspace: settings.workspace,
      roster: settings.config,
      ...rebootOptions(options),
      store,
      published: () => publishedManifest,
      targeted: Boolean(options.node?.length),
      wait: options.wait !== false,
      waitTimeoutMs: waitTimeoutMs(options.waitTimeout),
    })
  ).finally(() => ui.progress.stop());
  if (options.enrollment) reportEnrollment(report, options.enrollment);
  reportSelection(report, options);
  report.homelab = release;
  recordNodeReleases(report, release, settings.workspace);
  notes.push(
    ...(await meshChecks(canonical, nodes, run, Boolean(options.apply)))
  );
  notes.push(
    ...(await remoteMeshChecks(canonical, nodes, run, Boolean(options.apply)))
  );
  report.checks.push(...notes);
  // A worker that could not be retired, like any other failed check of the
  // fleet, means the run did not converge: it is not recorded as applied.
  if (notes.some(blocking)) report.ok = false;
  if (!options.apply) {
    report.checks.push(
      ...(await previewSuperWorkspaces(
        nodes.filter(
          (node) =>
            node.id !== canonical.manager.id &&
            idesOf(canonical).includes('super')
        ),
        canonical.workers,
        run
      ))
    );
  }
  enforceParity(canonical, report, Boolean(options.apply));
  if (settle) report.checks.push(await settle(report));
  applyAcceptance(report, options.failOnWarning === true);
  return outcome(report, planFingerprint, started);
}

export function enforceParity(
  definition: FleetDefinition,
  report: ManagerReport,
  apply: boolean
) {
  if (!definition.softwarePolicy) return;
  report.versionParity = measureParity(definition, report);
  const pendingPulls = new Set(
    report.nodes
      .filter((node) => node.verificationPending)
      .map((node) => node.node)
  );
  if (
    apply &&
    report.versionParity.nodes.some(
      (node) => node.pending.length > 0 && !pendingPulls.has(node.node)
    )
  )
    report.ok = false;
}

/** Called after recording deployment and the bucket's final evidence. */
export function applyAcceptance(
  report: ManagerReport,
  failOnWarning: boolean
): void {
  const warnings = [
    ...report.checks,
    ...report.nodes.flatMap((node) => node.checks),
  ].filter(
    (check) =>
      check.status === 'warn' || (check.status === 'fail' && !blocking(check))
  ).length;
  const accepted =
    report.ok &&
    !report.checks.some(blocking) &&
    (!failOnWarning || warnings === 0);
  report.acceptance = {
    failOnWarning,
    warnings,
    accepted,
  };
  report.ok = accepted;
}

/** What the request asks of each worker's bootstrap. */
async function preparePayload(
  options: FleetSyncOptions,
  settings: Settings,
  canonical: FleetDefinition,
  context: { run: Runner; bucket: ReturnType<typeof connection>['bucket'] }
): Promise<BootstrapPayload | null> {
  if (!options.apply) return null;
  const prepared = await prepareBootstrap(
    machineRoot(),
    options.revision!,
    context.run,
    { definition: canonical, checkout: settings.workspace }
  );
  if (!prepared) return null;
  return {
    ...prepared,
    ...requested(options),
    ...(context.bucket
      ? { workerBucket: serializeWorkerBucket(context.bucket) }
      : {}),
  };
}

function requested(
  options: FleetSyncOptions
): Pick<BootstrapPayload, 'restartBusy' | 'allowMiseDowngrade'> {
  return {
    ...(options.restartBusy === undefined
      ? {}
      : { restartBusy: options.restartBusy }),
    ...(allowsMiseDowngrade(options, options.revision)
      ? { allowMiseDowngrade: true }
      : {}),
  };
}

/** What selected the run's revision, and the approved one it replaces. */
function reportSelection(
  report: ManagerReport,
  options: FleetSyncOptions
): void {
  if (options.selection) report.selectedBy = options.selection;
  if (options.replaces) report.replacedRevision = options.replaces;
}

/** Maintenance reboots go one worker at a time, and a worker that does not
 * come back ready stops the others.
 */
function serial(
  options: FleetSyncOptions,
  definition: FleetDefinition
): { serial?: true } {
  return options.maintenanceReboot || definition.nativeSsh
    ? { serial: true }
    : {};
}

function rebootOptions(options: FleetSyncOptions): {
  readyBefore: string[];
  maintenanceReboot?: true;
  force?: true;
} {
  return {
    readyBefore: options.readyBefore ?? [],
    ...(options.maintenanceReboot ? { maintenanceReboot: true } : {}),
    ...(options.force ? { force: true } : {}),
  };
}

/** The workers this run enrolled, and why another was not: the checks land
 * on the worker they are about.
 */
export function reportEnrollment(
  report: ManagerReport,
  enrollment: NonNullable<FleetSyncOptions['enrollment']>
): void {
  report.enrolled = enrollment.enrolled;
  for (const { node, check } of enrollment.checks) {
    const entry = report.nodes.find((candidate) => candidate.node === node);
    if (!entry) continue;
    entry.checks.unshift(check);
    entry.diagnostics = entry.checks.map((each) => diagnostic(node, each));
    if (blocking(check)) report.ok = false;
  }
}

/** A revision new to the fleet is proven on one worker before the rest: the
 * one `--canary` or fleet.json names, else the first declared worker, and
 * the next reachable one when that cannot be reached. Repeating a revision
 * that already converged everywhere needs no canary, so every worker
 * converges at once.
 */
function canary(
  canonical: FleetDefinition,
  options: FleetSyncOptions
): { canary?: string } {
  if (
    options.canary &&
    !canonical.workers.some((worker) => worker.id === options.canary)
  )
    throw new FleetUsageError(
      '--canary names a worker fleet.json does not declare.'
    );
  const preferred =
    options.canary ?? canonical.canary ?? canonical.workers[0]?.id;
  return preferred && !options.rolledOut ? { canary: preferred } : {};
}

/** Saves the full JSON report, then renders the short human summary. */
async function outcome(
  report: Awaited<ReturnType<typeof synchronizeManager>>,
  planFingerprint: string,
  started: number
): Promise<CommandOutcome> {
  const data = { ...report, planFingerprint };
  const reportPath = await saveReport(machineRoot(), data);
  return {
    exitCode: report.ok ? 0 : 1,
    data,
    text: managerText(report, {
      color: stdoutColor(),
      durationMs: Date.now() - started,
      ...(reportPath ? { reportPath } : {}),
    }),
  };
}

function enrollmentRequired(
  canonical: FleetDefinition,
  revision: string
): CommandOutcome {
  const report = managerFailure(
    canonical,
    revision,
    'FLEET_MANAGER_ENROLLMENT_REQUIRED',
    'Create or migrate private manager connection overrides for the canonical fleet. Resolve conflicting IDs/SSH aliases; discovery cannot authorize membership.'
  );
  return failed(report);
}

/** Each node records the release it runs. The run's own commit is this
 * release; an older one keeps its commit and date, with no version.
 */
function recordNodeReleases(
  report: ManagerReport,
  release: ReleaseIdentity,
  workspace: string
): void {
  for (const node of report.nodes) {
    if (node.verificationPending) continue;
    const revision = node.appliedRevision ?? node.desiredRevision;
    const current = revision === release.revision;
    node.homelab = {
      version: current ? release.version : null,
      revision,
      committedAt: current
        ? release.committedAt
        : revision
          ? commitDate(revision, workspace)
          : null,
    };
  }
}

function failed(report: ReturnType<typeof managerFailure>): CommandOutcome {
  return {
    exitCode: 1,
    data: report,
    text: managerText(report, { color: stdoutColor() }),
  };
}

function deployWithMonitoring(
  payload: Awaited<ReturnType<typeof prepareBootstrap>>,
  canonical: FleetDefinition,
  run: Runner,
  ui: {
    progress: SyncProgress;
    interactiveAuthorization: boolean;
    /** The manager's checkout, and the roster an identity is recorded in. */
    workspace: string;
    roster: string;
    passwordLogin: boolean;
    readyBefore: string[];
    maintenanceReboot?: boolean;
    force?: boolean;
    store: PullStore | null;
    published: () => WorkerDeploymentManifest | null;
    targeted: boolean;
    wait: boolean;
    waitTimeoutMs: number;
  }
): DeployNode {
  // Asked once per run, and only when a worker needs them.
  let control: Promise<TailnetControl | null> | undefined;
  let computers: Promise<TailnetComputer[]> | undefined;
  const converge = convergeWorker(payload, canonical, run, ui);
  return async (node, revision) => {
    const manifest = ui.published();
    const pulled =
      ui.store && manifest
        ? await waitForPulledWorker(ui.store, node, manifest, ui)
        : null;
    if (pulled) return pulled;
    if (!payload || payload.revision !== revision)
      return {
        node: node.id,
        checks: [
          {
            id: 'source:bootstrap',
            status: 'fail' as const,
            summary: 'FLEET_APPROVED_BOOTSTRAP_UNAVAILABLE',
            remedy: {
              action:
                'Install Git on the manager and verify the approved source contains the tracked remote bootstrap and matches this package’s canonical fleet definition. Use the matching package release after a membership change. No manager credentials are forwarded.',
            },
          },
        ],
      };
    const enrolled = await deployWorker(node, revision, {
      definition: canonical,
      verifyConnectivity: (target) => sshConnectivity(target, run),
      playbook: packagePlaybook(run),
      accountHome: (target) => accountHome(target, run),
      converge,
      control: () =>
        (control ??= fleetTailnetControl(canonical.tailnet, secret)),
      computers: () =>
        (computers ??= discoverTailnet(run).then((found) => found.computers)),
      readyBefore: ui.readyBefore,
      ...(ui.maintenanceReboot ? { maintenanceReboot: true } : {}),
      ...(ui.force ? { force: true } : {}),
      acceptsTailnetKey: readsTailnetKey(payload.script),
    });
    if (ui.store && manifest && !enrolled.checks.some(blocking)) {
      await recordInitialPullEnrollment(ui.store, node.id, manifest, enrolled);
    }
    return enrolled;
  };
}

function shouldPublishDeployment(
  options: FleetSyncOptions,
  payload: BootstrapPayload | null,
  checks: Check[]
): boolean {
  return Boolean(
    options.apply &&
    payload?.config &&
    !options.node?.length &&
    !checks.some(blocking)
  );
}

async function publishForWorkers(
  store: PullStore | null,
  canonical: FleetDefinition,
  input: {
    options: FleetSyncOptions;
    payload: BootstrapPayload;
    scoped: FleetDefinition;
  }
): Promise<{ manifest: WorkerDeploymentManifest | null; check: Check }> {
  if (!store) {
    return {
      manifest: null,
      check: {
        id: 'deployment:publish',
        status: 'warn',
        required: false,
        summary: 'DEPLOYMENT_BUCKET_NOT_CONFIGURED',
        remedy: {
          action:
            'Configure a storage bucket under "state" in fleet.json so workers can pull approved deployments automatically.',
        },
      },
    };
  }
  const { options, payload, scoped } = input;
  try {
    const published = await publishDeployment(store, {
      revision: options.revision!,
      sourceRepository: canonical.source.repository,
      config: payload.config!,
      ...(payload.clientSettings
        ? { clientSettings: payload.clientSettings }
        : {}),
      restartBusy: payload.restartBusy !== false,
      allowMiseDowngrade: payload.allowMiseDowngrade === true,
      parkedWorkers: Object.keys(readParked()),
      ...canary(scoped, options),
      bundleBytes: Buffer.from(payload.bundle, 'base64'),
      bundleSha256: payload.digest,
    });
    return {
      manifest: published.manifest,
      check: {
        id: 'deployment:publish',
        status: 'pass',
        summary: `Published immutable deployment ${published.manifest.id.slice(0, 12)} for revision ${options.revision!.slice(0, 12)} to the bucket.`,
      },
    };
  } catch {
    return {
      manifest: null,
      check: {
        id: 'deployment:publish',
        status: 'fail',
        summary: 'DEPLOYMENT_PUBLISH_FAILED',
        remedy: {
          action:
            'Check the bucket credentials and connectivity (homelab state), then rerun converge to publish the deployment.',
        },
      },
    };
  }
}

export async function waitForPulledWorker(
  store: PullStore,
  node: FleetNode,
  manifest: WorkerDeploymentManifest,
  ui: {
    targeted: boolean;
    progress: SyncProgress;
    wait: boolean;
    waitTimeoutMs: number;
  }
): Promise<WorkerDeployment | null> {
  let prior;
  try {
    prior = await readWorkerStatus(store, node.id);
  } catch {
    return {
      node: node.id,
      checks: [
        {
          id: 'worker:pull-sync',
          status: 'fail',
          summary: 'PULL_STATUS_READ_FAILED',
          remedy: {
            action: 'Verify bucket read access and the worker status document.',
          },
        },
      ],
    };
  }
  if (!prior || (ui.targeted && staleVerification(prior.verifiedAt)))
    return null;
  if (!ui.wait) {
    if (
      prior.deploymentId === manifest.id &&
      (!prior.ok || !staleVerification(prior.verifiedAt))
    )
      return pulledWorkerReport(node, manifest, prior);
    return {
      node: node.id,
      verificationPending: true,
      checks: [
        {
          id: 'worker:pull-sync',
          status: 'pass',
          summary: `Deployment ${manifest.id.slice(0, 12)} published; worker verification pending.`,
        },
      ],
    };
  }
  ui.progress.step(node.id, 'Waiting for worker to pull deployment');
  const waited = await waitForWorkers(store, manifest.id, [node.id], {
    timeoutMs: ui.waitTimeoutMs,
  });
  const reported = waited.get(node.id);
  if (!reported) {
    return {
      node: node.id,
      checks: [
        {
          id: 'worker:pull-sync',
          status: 'fail',
          summary: 'WORKER_PULL_TIMEOUT',
          remedy: {
            action:
              'The worker did not report pull convergence before the wait deadline. Check its connectivity and journalctl -u homelab-worker-pull on the worker.',
          },
        },
      ],
    };
  }
  return pulledWorkerReport(node, manifest, reported);
}

function pulledWorkerReport(
  node: FleetNode,
  manifest: WorkerDeploymentManifest,
  reported: WorkerPullStatus
): NodeReport {
  return {
    node: node.id,
    checks: [
      ...reported.checks,
      {
        id: 'worker:pull-sync',
        status: reported.ok ? 'pass' : 'fail',
        summary: reported.ok
          ? `Worker pulled and verified deployment ${manifest.id.slice(0, 12)} at revision ${manifest.revision.slice(0, 12)}.`
          : (reported.failureCode ?? 'WORKER_PULL_FAILED'),
        ...(reported.ok
          ? {}
          : {
              remedy: {
                action:
                  'Inspect journalctl -u homelab-worker-pull on the worker; it will retry automatically on its next tick.',
              },
            }),
      },
    ],
  };
}

async function recordInitialPullEnrollment(
  store: PullStore,
  node: string,
  manifest: WorkerDeploymentManifest,
  enrolled: NodeReport
): Promise<void> {
  await writeWorkerStatus(store, {
    version: 1,
    node,
    deploymentId: manifest.id,
    revision: manifest.revision,
    configSha256: manifest.configSha256,
    status: 'converged',
    ok: true,
    verifiedAt: new Date().toISOString(),
    durationMs: 0,
    lastVerifiedDeploymentId: manifest.id,
    lastVerifiedRevision: manifest.revision,
    checks: enrolled.checks,
  }).catch(() => undefined);
}

function waitTimeoutMs(raw: number | string | undefined): number {
  if (raw === undefined) return 300_000;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1 || parsed > 3600)
    throw new FleetUsageError(
      '--wait-timeout must be between 1 and 3600 seconds.'
    );
  return Math.round(parsed * 1000);
}

/** The account's home on a worker, as its SSH alias reports it. */
async function accountHome(
  node: FleetNode,
  run: Runner
): Promise<string | null> {
  const result = await run([...sshArgs(node), 'printf "%s" "$HOME"'], {
    timeoutMs: 20_000,
  });
  return result.ok && /^\/[A-Za-z0-9._/-]{1,4000}$/.test(result.stdout)
    ? result.stdout
    : null;
}

/** One converge of a worker: privilege, Vault, the bootstrap, then what is
 * verified from the manager and the worker's monitoring.
 */
function convergeWorker(
  payload: Awaited<ReturnType<typeof prepareBootstrap>>,
  canonical: FleetDefinition,
  run: Runner,
  ui: {
    progress: SyncProgress;
    interactiveAuthorization: boolean;
    workspace: string;
    roster: string;
    passwordLogin: boolean;
  }
) {
  return async (
    node: FleetNode,
    revision: string,
    tailnetKey?: string
  ): Promise<NodeReport> => {
    // Password prompts need a quiet terminal: no spinner while authorizing.
    if (ui.interactiveAuthorization) {
      ui.progress.stop();
      const checks = await authorizePrivilege(
        node,
        payload!.authorizeSudo,
        run
      );
      if (checks.length) return { node: node.id, checks };
    }
    const vault = {
      interactive: ui.interactiveAuthorization,
      passwordLogin: ui.passwordLogin,
    };
    if (ui.interactiveAuthorization) ui.progress.stop();
    const before = await authorizeVault(node, vault, run);
    ui.progress.step(node.id, 'Converging (remote lock, install, verify)');
    const bootstrap = () =>
      bootstrapRemote(node, payload!, run, {
        progress: (line) => ui.progress.step(node.id, line),
        ...(tailnetKey ? { tailnetKey } : {}),
      });
    let result = await bootstrap();
    if (
      await recoverGithub(node, result.checks, canonical, {
        interactiveAuthorization: ui.interactiveAuthorization,
        stop: () => ui.progress.stop(),
        run,
      })
    )
      result = await bootstrap();
    // A fresh node gets vault from the bootstrap; log it in now. Its provider
    // checks in this run predate the login, so the next sync verifies them.
    result.checks.push(
      ...(before.length ? before : await authorizeVault(node, vault, run))
    );
    // Workers are Linux by definition.
    ui.progress.step(node.id, 'Verifying SSH, OS and T3');
    result.checks.push(...(await inspectBootstrap(node, run)));
    const ownedWorkspace =
      readWorkerStates().workers[node.id]?.superWorkspaceId;
    result.checks.push(
      ...(await workerChecks(enabled(idesOf(canonical), IDES), node, {
        run,
        workspace: ui.workspace,
        earlier: result.checks,
        ...(ownedWorkspace ? { ownedWorkspace } : {}),
        rememberWorkspace: async (id) => {
          await changeWorkers(stateContext(run), (current) => {
            const entry = { ...current[node.id] };
            if (id) entry.superWorkspaceId = id;
            else delete entry.superWorkspaceId;
            return { [node.id]: entry };
          });
        },
        remember: async (id, identity) => {
          await rememberEnvironment(ui.roster, id, identity);
        },
        pair: (target) =>
          pairIfRequested(target, {
            roster: ui.roster,
            run,
            manager: managerT3(run),
            authorizeFirstPairing: () =>
              authorizeFirstPairing(
                target.id,
                canonical.t3?.pairOnEnrollment,
                ui
              ),
          }),
      }))
    );
    if (
      result.checks.some(
        (check) =>
          check.id === 'workstation:configuration' && check.status === 'pass'
      )
    ) {
      result.checks = result.checks.filter(
        (check) => check.id !== 'beszel:freshness'
      );
      ui.progress.step(node.id, 'Enrolling monitoring');
      result.checks.push(
        ...(await synchronizeMonitoring(node, canonical, revision, run))
      );
    }
    return result;
  };
}

function scopeDefinition(canonical: FleetDefinition, ids?: string[]) {
  return ids?.length
    ? {
        ...canonical,
        workers: canonical.workers.filter((node) => ids.includes(node.id)),
      }
    : canonical;
}
function interfaceOptions(options: FleetSyncOptions) {
  return {
    progress: syncProgress(!options.json),
    passwordLogin: Boolean(options.vaultPasswordLogin),
    interactiveAuthorization: Boolean(
      options.interactiveAuthorization &&
      !options.json &&
      !options.nonInteractive
    ),
  };
}
