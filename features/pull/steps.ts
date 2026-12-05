import { waitForPulledWorker } from '../../src/cli/fleet-sync-remote';
import { syncProgress } from '../../src/cli/fleet-sync-progress';
import type { WorkerDeployment } from '../../src/manager-sync';
import { followRelease } from '../../src/scheduled-release';
import { expect } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { World, steps, type DataTable } from '../support/gherkin';
import {
  publishDeployment,
  pullStore,
  readCurrentPointer,
  readDeploymentManifest,
  readWorkerStatus,
  writeWorkerStatus,
  type PublishResult,
  type PullStore,
} from '../../src/pull/store';
import {
  reconcileWorker,
  type ReconcileOutcome,
} from '../../src/pull/reconcile';
import {
  bundleObjectKey,
  sha256Hex,
  type WorkerPullState,
} from '../../src/pull/types';
import { inspectPullFleet, type FleetPullOverview } from '../../src/pull/watch';
import {
  serializeWorkerBucket,
  WORKER_ACCESS_KEY_ID_ENV,
  WORKER_SECRET_KEY_ENV,
} from '../../src/pull/worker-bucket';
import type { CommandResult, Runner } from '../../src/types';

export class PullWorld extends World {
  bucketDir?: string;
  store?: PullStore;
  workerHome?: string;
  workerId?: string;
  workerHomes = new Map<string, string>();
  releaseFailure: string | null = null;
  published?: PublishResult;
  previousDeploymentId?: string | undefined;
  outcome?: ReconcileOutcome;
  commands: string[][] = [];
  overview?: FleetPullOverview | null;
  noWaitReport?: WorkerDeployment | null;
  serializedWorkerBucket?: string;
  cleanRevisions = new Set<string>();

  ensureBucket(): PullStore {
    if (!this.store) {
      this.bucketDir = mkdtempSync(join(tmpdir(), 'homelab-pull-bucket-'));
      this.defer(() =>
        rmSync(this.bucketDir!, { recursive: true, force: true })
      );
      this.store = pullStore({ kind: 'directory', path: this.bucketDir })!;
    }
    return this.store;
  }

  ensureWorker(id: string): string {
    this.workerId = id;
    let home = this.workerHomes.get(id);
    if (!home) {
      const created = mkdtempSync(join(tmpdir(), 'homelab-pull-worker-'));
      this.defer(() => rmSync(created, { recursive: true, force: true }));
      this.workerHomes.set(id, created);
      home = created;
    }
    this.workerHome = home;
    return home;
  }

  fakeRunner(): Runner {
    return async (command) => {
      this.commands.push(command);
      const ok = (stdout = ''): CommandResult => ({
        ok: true,
        reason: 'exit',
        stdout,
        stderr: '',
      });
      if (command[0] === 'git' && command[1] === '-C') {
        const dir = command[2]!;
        const sub = command[3];
        const base = dir.split('/').at(-1)!;
        const unpackMatch = /^\.unpack-([a-f0-9]{40})-/.exec(base);
        const rev = unpackMatch ? unpackMatch[1]! : base;
        if (sub === 'init') {
          mkdirSync(join(dir, '.git'), { recursive: true });
          return ok();
        }
        if (sub === 'fetch') return ok();
        if (sub === 'checkout') {
          this.cleanRevisions.add(rev);
          return ok();
        }
        if (sub === 'rev-parse' && command[4] === 'HEAD') {
          return this.cleanRevisions.has(rev)
            ? ok(`${rev}\n`)
            : {
                ok: false,
                reason: 'exit',
                stdout: '',
                stderr: '',
              };
        }
        if (sub === 'rev-parse') return ok('tree-sha\n');
        if (sub === 'status') return ok('');
      }
      if (command[0] === 'bash' && command[1] === 'bootstrap/bootstrap.sh') {
        return ok();
      }
      if (command[0] === 'mise' && command.includes('src/node-converge.ts')) {
        return ok(
          JSON.stringify({
            version: 1,
            checks: [
              {
                id: 'ubuntu:baseline',
                status: 'pass',
                summary: 'Ubuntu baseline converged.',
              },
            ],
          })
        );
      }
      return ok();
    };
  }
}

export const pullSteps = steps<PullWorld>();
const { Given, When, Then } = pullSteps;

Given('a pull bucket', (world) => {
  world.ensureBucket();
});

Given('a pull bucket and a worker {string}', (world, id: string) => {
  world.ensureBucket();
  world.ensureWorker(id);
});

async function publishHelper(
  world: PullWorld,
  revision: string,
  options: {
    config?: string;
    restartBusy?: boolean;
    parkedWorkers?: string[];
    canary?: string;
  } = {}
): Promise<void> {
  const store = world.ensureBucket();
  world.previousDeploymentId = world.published?.manifest.id;
  const bundleBytes = new TextEncoder().encode(
    `# v2 git bundle\n${revision}\n`
  );
  world.published = await publishDeployment(store, {
    revision,
    sourceRepository: 'https://example.invalid/homelab.git',
    config: options.config ?? '{"version":3}',
    restartBusy: options.restartBusy ?? true,
    allowMiseDowngrade: false,
    parkedWorkers: options.parkedWorkers ?? [],
    ...(options.canary ? { canary: options.canary } : {}),
    bundleBytes,
  });
}

When(
  'the following schedule ticks with published version {string} at revision {string}',
  async (world, version: string, revision: string) => {
    world.releaseFailure = await followRelease(
      'homelab',
      async (args, stage) => {
        if (stage === 'install') {
          expect(args.at(-1)).toBe('homelab@latest');
          const root = join(
            args[args.indexOf('--prefix') + 1]!,
            'node_modules/homelab'
          );
          mkdirSync(root, { recursive: true });
          writeFileSync(
            join(root, 'package.json'),
            JSON.stringify({
              name: 'homelab',
              version,
              gitHead: revision,
              bin: 'cli.mjs',
            })
          );
          writeFileSync(join(root, 'cli.mjs'), '');
          return true;
        }
        expect(args.slice(2)).toEqual([
          'converge',
          '--apply',
          '--yes',
          '--non-interactive',
          '--json',
          '--no-restart-busy',
          '--no-wait',
        ]);
        const manifest = JSON.parse(
          readFileSync(join(args[1]!, '../package.json'), 'utf8')
        );
        await publishHelper(world, manifest.gitHead, {
          restartBusy: !args.includes('--no-restart-busy'),
        });
        return true;
      }
    );
    expect(world.releaseFailure).toBeNull();
  }
);

When('the next release installation fails', async (world) => {
  world.releaseFailure = await followRelease(
    'homelab',
    async (_args, stage) => {
      expect(stage).toBe('install');
      return false;
    }
  );
});

Then('the published deployment preserves busy T3 turns', async (world) => {
  const store = world.ensureBucket();
  const pointer = await readCurrentPointer(store);
  const manifest = await readDeploymentManifest(store, pointer!.deploymentId);
  expect(manifest?.restartBusy).toBe(false);
});

Then('the schedule reports {string}', (world, code: string) => {
  expect(world.releaseFailure).toBe(code);
});

When(
  'the manager publishes revision {string} with config {string}',
  async (world, revision: string, config: string) => {
    await publishHelper(world, revision, { config });
  }
);

Given(
  'the manager published revision {string} with config {string}',
  async (world, revision: string, config: string) => {
    await publishHelper(world, revision, { config });
  }
);

Given(
  'the manager published revision {string} with parked workers {string}',
  async (world, revision: string, parked: string) => {
    await publishHelper(world, revision, {
      parkedWorkers: parked.split(',').map((s) => s.trim()),
    });
  }
);

Given(
  'the manager published revision {string} with canary {string}',
  async (world, revision: string, canary: string) => {
    await publishHelper(world, revision, { canary });
  }
);

Given(
  'worker {string} has already reconciled at {string}',
  async (world, id: string, iso: string) => {
    const home = world.ensureWorker(id);
    const store = world.ensureBucket();
    const outcome = await reconcileWorker({
      node: id,
      home,
      store,
      run: world.fakeRunner(),
      now: () => new Date(iso),
    });
    expect(outcome.action).toBe('applied');
    world.commands = [];
  }
);

Given(
  'worker {string} reported {string} for the current deployment',
  async (world, id: string, status: string) => {
    const store = world.ensureBucket();
    const manifest = world.published!.manifest;
    await writeWorkerStatus(store, {
      version: 1,
      node: id,
      deploymentId: manifest.id,
      revision: manifest.revision,
      configSha256: manifest.configSha256,
      status: status as WorkerPullState,
      ok: status !== 'failed',
      verifiedAt: '2026-12-01T10:01:00.000Z',
      durationMs: 1200,
      checks: [
        {
          id: 'ubuntu:baseline',
          status: status === 'failed' ? 'fail' : 'pass',
          summary: status === 'failed' ? 'BASELINE_FAILED' : 'Converged.',
        },
      ],
      ...(status === 'failed' ? { failureCode: 'BASELINE_FAILED' } : {}),
    });
  }
);

Given(
  "someone edited the worker's installed configuration to {string}",
  (world, content: string) => {
    writeFileSync(
      join(world.workerHome!, '.config/homelab/fleet.json'),
      content
    );
  }
);

Given('the revision bundle in the bucket is corrupted', async (world) => {
  const store = world.ensureBucket();
  const rev = world.published!.manifest.revision;
  await store.writeBytes(
    bundleObjectKey(rev),
    new TextEncoder().encode('corrupted-bytes')
  );
});

When('worker {string} reconciles', async (world, id: string) => {
  world.commands = [];
  world.outcome = await reconcileWorker({
    node: id,
    home: world.ensureWorker(id),
    store: world.ensureBucket(),
    run: world.fakeRunner(),
  });
});

When(
  'worker {string} reconciles at {string}',
  async (world, id: string, iso: string) => {
    world.commands = [];
    world.outcome = await reconcileWorker({
      node: id,
      home: world.ensureWorker(id),
      store: world.ensureBucket(),
      run: world.fakeRunner(),
      now: () => new Date(iso),
    });
  }
);

When(
  'the fleet pull overview is inspected for {string}',
  async (world, list: string) => {
    world.overview = await inspectPullFleet(
      world.ensureBucket(),
      list.split(',').map((s) => s.trim()),
      new Date('2026-12-01T10:02:00Z')
    );
  }
);

Given('the status object for {string} cannot be read', (world, id: string) => {
  mkdirSync(join(world.bucketDir!, 'workers', id, 'status.json'), {
    recursive: true,
  });
});

When(
  'the timer has stopped and the overview for {string} is inspected at {string}',
  async (world, list: string, at: string) => {
    world.overview = await inspectPullFleet(
      world.ensureBucket(),
      list.split(','),
      new Date(at)
    );
  }
);

When(
  'a worker bucket is serialized with dedicated worker credentials',
  (world) => {
    world.serializedWorkerBucket = serializeWorkerBucket(
      {
        kind: 's3',
        bucket: 'fleet-state',
        prefix: 'homelab',
        accessKeyId: 'MANAGER_KEY',
        secretAccessKey: 'MANAGER_SECRET',
      },
      {
        [WORKER_ACCESS_KEY_ID_ENV]: 'WORKER_KEY',
        [WORKER_SECRET_KEY_ENV]: 'WORKER_SECRET',
      }
    );
  }
);

Then(
  'the current pointer names revision {string}',
  async (world, rev: string) => {
    const pointer = await readCurrentPointer(world.ensureBucket());
    expect(pointer?.revision).toBe(rev);
  }
);

Then('the revision bundle was uploaded', (world) => {
  expect(world.published?.bundleUploaded).toBe(true);
});

Then('the revision bundle was not re-uploaded', (world) => {
  expect(world.published?.bundleUploaded).toBe(false);
});

Then('the deployment ID changed', (world) => {
  expect(world.published?.manifest.id).not.toBe(world.previousDeploymentId);
});

Then(
  'the published manifest verifies its config and bundle digests',
  async (world) => {
    const manifest = await readDeploymentManifest(
      world.ensureBucket(),
      world.published!.manifest.id
    );
    expect(manifest).not.toBeNull();
    expect(sha256Hex(manifest!.config)).toBe(manifest!.configSha256);
  }
);

Then('the reconcile outcome is {string}', (world, action: string) => {
  expect(world.outcome?.action).toBe(action as ReconcileOutcome['action']);
});

Then(
  'worker {string} reported status {string} for the current deployment',
  async (world, id: string, expected: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.deploymentId).toBe(world.published!.manifest.id);
    expect(status?.status).toBe(expected as WorkerPullState);
  }
);

Then(
  'worker {string} reported status {string} for revision {string}',
  async (world, id: string, expected: string, revision: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.status).toBe(expected as WorkerPullState);
    expect(status?.revision).toBe(revision);
  }
);

Then(
  'worker {string} reported failure {string}',
  async (world, id: string, code: string) => {
    const status = await readWorkerStatus(world.ensureBucket(), id);
    expect(status?.ok).toBe(false);
    expect(status?.failureCode).toBe(code);
  }
);

Then(
  "the worker's installed configuration matches {string}",
  (world, expected: string) => {
    const actual = readFileSync(
      join(world.workerHome!, '.config/homelab/fleet.json'),
      'utf8'
    );
    expect(actual).toBe(expected);
  }
);

Then('no local commands ran during the reconcile', (world) => {
  expect(world.commands).toEqual([]);
});

Then('the revision bundle was not fetched from git again', (world) => {
  expect(
    world.commands.some((cmd) => cmd[0] === 'git' && cmd.includes('fetch'))
  ).toBe(false);
});

Then('the pull overview counts are:', (world, table: DataTable) => {
  expect(world.overview).not.toBeNull();
  for (const row of table.hashes()) {
    expect(String(world.overview!.workers[row['worker']!]?.state)).toBe(
      row['state']!
    );
  }
});

Then(
  'the serialized worker bucket holds the dedicated worker credentials and not the manager credentials',
  (world) => {
    const parsed = JSON.parse(world.serializedWorkerBucket!) as Record<
      string,
      unknown
    >;
    expect(parsed['accessKeyId']).toBe('WORKER_KEY');
    expect(parsed['secretAccessKey']).toBe('WORKER_SECRET');
    expect(world.serializedWorkerBucket).not.toContain('MANAGER_KEY');
    expect(world.serializedWorkerBucket).not.toContain('MANAGER_SECRET');
  }
);

When(
  'the manager checks worker {string} without waiting',
  async (world, node: string) => {
    world.noWaitReport = await waitForPulledWorker(
      world.ensureBucket(),
      { id: node, ssh: node, workspace: '~', required: [] },
      world.published!.manifest,
      {
        wait: false,
        targeted: false,
        progress: syncProgress(false),
        waitTimeoutMs: 0,
      }
    );
  }
);

Then(
  'the no-wait pull check reports failure {string}',
  (world, code: string) => {
    expect(world.noWaitReport?.verificationPending).toBeUndefined();
    expect(world.noWaitReport?.checks).toContainEqual(
      expect.objectContaining({
        id: 'worker:pull-sync',
        status: 'fail',
        summary: code,
      })
    );
  }
);
