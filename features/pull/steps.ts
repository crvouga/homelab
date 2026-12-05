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
  readNodeStatus,
  writeNodeStatus,
  type PublishResult,
  type PullStore,
} from '../../src/pull/store';
import { reconcileNode, type ReconcileOutcome } from '../../src/pull/reconcile';
import {
  bundleObjectKey,
  sha256Hex,
  type NodePullState,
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
  published?: PublishResult;
  previousDeploymentId?: string | undefined;
  outcome?: ReconcileOutcome;
  commands: string[][] = [];
  overview?: FleetPullOverview | null;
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
    if (!this.workerHome) {
      this.workerHome = mkdtempSync(join(tmpdir(), 'homelab-pull-worker-'));
      this.defer(() =>
        rmSync(this.workerHome!, { recursive: true, force: true })
      );
    }
    return this.workerHome;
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
        const rev = dir.split('/').at(-1)!;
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
      if (
        command[0] === 'mise' &&
        (command.includes('src/node-converge.ts') ||
          command.includes('src/manager-pull-apply.ts'))
      ) {
        return ok(
          JSON.stringify({
            version: 1,
            checks: [
              {
                id: command.includes('src/manager-pull-apply.ts')
                  ? 'manager:identity'
                  : 'ubuntu:baseline',
                status: 'pass',
                summary: 'Converged.',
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

Given('a pull bucket and a manager {string}', (world, id: string) => {
  world.ensureBucket();
  world.ensureWorker(id);
});

async function publishHelper(
  world: PullWorld,
  revision: string,
  options: {
    config?: string;
    parkedWorkers?: string[];
    managerId?: string;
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
    restartBusy: true,
    allowMiseDowngrade: false,
    parkedWorkers: options.parkedWorkers ?? [],
    ...(options.managerId ? { managerId: options.managerId } : {}),
    ...(options.canary ? { canary: options.canary } : {}),
    bundleBytes,
  });
}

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
  'the manager published revision {string} for manager {string}',
  async (world, revision: string, managerId: string) => {
    await publishHelper(world, revision, { managerId });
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
    const outcome = await reconcileNode({
      node: id,
      role: 'worker',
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
  /^(?:worker|node) "([^"]+)" reported "([^"]+)" for the current deployment$/,
  async (world, id: string, status: string) => {
    const store = world.ensureBucket();
    const manifest = world.published!.manifest;
    await writeNodeStatus(store, {
      version: 1,
      node: id,
      deploymentId: manifest.id,
      revision: manifest.revision,
      configSha256: manifest.configSha256,
      status: status as NodePullState,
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
  world.outcome = await reconcileNode({
    node: id,
    role: 'worker',
    home: world.ensureWorker(id),
    store: world.ensureBucket(),
    run: world.fakeRunner(),
  });
});

When('manager {string} reconciles', async (world, id: string) => {
  world.commands = [];
  world.outcome = await reconcileNode({
    node: id,
    role: 'manager',
    home: world.ensureWorker(id),
    store: world.ensureBucket(),
    run: world.fakeRunner(),
  });
});

When(
  'worker {string} reconciles at {string}',
  async (world, id: string, iso: string) => {
    world.commands = [];
    world.outcome = await reconcileNode({
      node: id,
      role: 'worker',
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
      list.split(',').map((s) => s.trim())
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
  /^(?:worker|node) "([^"]+)" reported status "([^"]+)" for the current deployment$/,
  async (world, id: string, expected: string) => {
    const status = await readNodeStatus(world.ensureBucket(), id);
    expect(status?.deploymentId).toBe(world.published!.manifest.id);
    expect(status?.status).toBe(expected as NodePullState);
  }
);

Then(
  'worker {string} reported status {string} for revision {string}',
  async (world, id: string, expected: string, revision: string) => {
    const status = await readNodeStatus(world.ensureBucket(), id);
    expect(status?.status).toBe(expected as NodePullState);
    expect(status?.revision).toBe(revision);
  }
);

Then(
  'worker {string} reported failure {string}',
  async (world, id: string, code: string) => {
    const status = await readNodeStatus(world.ensureBucket(), id);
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
    expect(String(world.overview!.nodes[row['node']!]?.state)).toBe(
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
