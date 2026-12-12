import { desktopChecks } from './screen-sharing';
import { agentOomCheck } from './platform/agent-oom-check';
import {
  pressureEvents,
  rendererCheck,
  t3Protection,
} from './platform/resource-verify';
import { workerCapacity } from './worker-capacity';
import {
  backgroundActivityChecks,
  declaredProfile,
} from './t3/background-activity';
import { userInfo, hostname } from 'node:os';
import { hostId } from './topology';
import { configPath, fleet } from './fleet-config';
import { workerSelection } from '../bootstrap/worker-tools';
import { browserCheck, dockerRunCheck } from './worker-capability-checks';
import { gitChecks } from './git-identity';
import type { Check, Runner } from './types';
import { UBUNTU_WORKER } from './platform/ubuntu-worker';
import { workerAccessChecks } from './worker-access-checks';
import { record } from './config';
import { workerExposure } from './exposure';
import { exposureCheck } from './worker-exposure';
import { notApplicable, offReason, workerFeatures } from './worker-features';

export async function workerReadiness(
  run: Runner,
  nodeId = hostId(hostname()),
  root = process.cwd()
): Promise<Check[]> {
  const features = workerFeatures(fleet, nodeId);
  const exposure = workerExposure(fleet, nodeId);
  const sharing = fleet.workers.find(
    (entry) => entry.id === nodeId
  )?.screenSharing;
  const results = await Promise.all([
    UBUNTU_WORKER.hostChecks(
      userInfo().username,
      run,
      features,
      fleet.workers.find((entry) => entry.id === nodeId)?.powerRecoveryNote
    ),
    workerAccessChecks(run, nodeId),
    singletonCheck(run, nodeId),
    exposureCheck(exposure, run),
    sharing ? desktopChecks(sharing.port, run) : [],
    gitChecks(fleet.git, run),
    pressureEvents(run),
    agentOomCheck(run, userInfo().homedir),
    features.session === 'desktop' ? rendererCheck(run) : [],
    t3Protection(exposure.t3Port, run),
    workerCapacity(root, nodeId, run),
    // Measured where T3 runs, so an upgrade that reset the profile shows.
    backgroundActivityChecks(declaredProfile(fleet, nodeId), {
      run,
      apply: false,
    }),
  ]);
  // Sample the idle worker before either smoke test adds its own load.
  const docker = features.containers
    ? await dockerRunCheck(run)
    : notApplicable('worker:docker-run', offReason(features, 'docker'));
  const browser = await browserCheck(
    run,
    workerSelection(fleet, nodeId).profiles.includes('web')
  );
  return [...results.flat(), docker, browser];
}

async function singletonCheck(run: Runner, nodeId: string): Promise<Check> {
  const revision = await run(['git', 'rev-parse', 'HEAD']);
  const singleton = await run(
    [
      'python3',
      '-B',
      'cliproxy/scripts/fleet_sync.py',
      '--definition',
      configPath(),
      '--node',
      nodeId,
      '--revision',
      revision.stdout.trim(),
    ],
    { timeoutMs: 180_000 }
  );
  let proxy: Check = {
    id: 'worker:proxy-singleton',
    status: 'fail',
    summary:
      'Singleton gateway ownership or client-only role could not be verified.',
  };
  try {
    const value: unknown = JSON.parse(singleton.stdout);
    if (
      singleton.ok &&
      record(value) &&
      Array.isArray(value['phases']) &&
      value['phases'].length &&
      value['phases'].every(
        (item) => record(item) && item['status'] === 'unchanged'
      )
    )
      proxy = {
        ...proxy,
        status: 'pass',
        summary:
          'Declared gateway host/client-only role verified without changing runtime identity.',
      };
  } catch {
    /* Raw proxy output is never exposed. */
  }
  return proxy;
}
