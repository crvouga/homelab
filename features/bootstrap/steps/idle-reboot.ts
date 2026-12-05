import { expect } from 'bun:test';
import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { steps } from '../../support/gherkin';
import { part, type BootstrapWorld } from './world';

const root = resolve(import.meta.dir, '../../..');
const script = join(root, 'ansible/ubuntu/idle-reboot.py');
const probe = join(root, 'ansible/ubuntu/t3-idle.py');

/** One worker, as the script sees it: the files it reads and a stand-in for
 * the reboot command, which leaves a marker instead of rebooting the machine
 * the scenario runs on.
 */
const worker = part((world) => {
  const directory = world.directory('idle-reboot-');
  const reboot = join(directory, 'reboot');
  const rebooted = join(directory, 'rebooted');
  writeFileSync(reboot, `#!/bin/sh\ntouch '${rebooted}'\n`);
  chmodSync(reboot, 0o755);
  return {
    directory,
    reboot,
    rebooted,
    required: join(directory, 'reboot-required'),
    uptime: join(directory, 'uptime'),
    lock: join(directory, 'lock-frontend'),
    operationLock: join(directory, 'remote-operation.lock'),
    state: join(directory, 'statev2.sqlite'),
    database: undefined as Database | undefined,
    said: '',
  };
});

export const idleReboot = steps<BootstrapWorld>();
const { Given, When, Then } = idleReboot;

Given('the worker needs a reboot to finish an update', (world) => {
  writeFileSync(worker(world).required, '*** System restart required ***\n');
});

Given('the worker has been up for {int} minutes', (world, minutes: number) => {
  writeFileSync(worker(world).uptime, `${minutes * 60}.00 1000.00\n`);
});

Given('T3 keeps its runs in a database', (world) => {
  const state = worker(world);
  state.database = new Database(state.state);
  state.database.run(
    'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT)'
  );
});

Given("T3's database holds no table of runs", (world) => {
  new Database(worker(world).state).close();
});

Given(
  /^T3 recorded an agent turn that (completed|is still running) (\d+) minutes ago$/,
  (world, how: string, minutes: string) => {
    const { database } = worker(world);
    if (!database) throw new Error('The scenario gives T3 no database.');
    const began = new Date(Date.now() - Number(minutes) * 60_000).toISOString();
    database.run(
      'INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?)',
      [
        'run-1',
        how === 'completed' ? 'completed' : 'running',
        began,
        how === 'completed' ? began : null,
      ]
    );
  }
);

/** Something holds the package lock for as long as the scenario lasts. */
Given('the package manager is busy', async (world) => {
  const { lock } = worker(world);
  const holder = Bun.spawn(
    [
      'python3',
      '-I',
      '-c',
      "import fcntl, sys, time\nh = open(sys.argv[1], 'a')\nfcntl.lockf(h, fcntl.LOCK_EX)\nprint('held', flush=True)\ntime.sleep(60)",
      lock,
    ],
    { stdout: 'pipe' }
  );
  world.defer(() => holder.kill());
  const reader = holder.stdout.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain('held');
});

Given('a fleet operation holds its lock', async (world) => {
  const { operationLock } = worker(world);
  const holder = Bun.spawn(
    [
      'python3',
      '-I',
      '-c',
      "import fcntl, sys, time\nh = open(sys.argv[1], 'a')\nfcntl.flock(h, fcntl.LOCK_EX)\nprint('held', flush=True)\ntime.sleep(60)",
      operationLock,
    ],
    { stdout: 'pipe' }
  );
  world.defer(() => holder.kill());
  const reader = holder.stdout.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toContain('held');
});

When(
  /^the idle reboot runs, wanting (\d+) minutes of uptime and (\d+) minutes without an agent turn$/,
  (world, uptime: string, quiet: string) => {
    const state = worker(world);
    if (state.database) state.database.close();
    const ran = Bun.spawnSync(
      [
        'python3',
        '-I',
        '-B',
        script,
        '--t3-idle',
        probe,
        '--state',
        state.state,
        '--idle-minutes',
        quiet,
        '--min-uptime-minutes',
        uptime,
        '--reboot-required',
        state.required,
        '--uptime',
        state.uptime,
        '--dpkg-lock',
        state.lock,
        '--operation-lock',
        state.operationLock,
        '--reboot-command',
        state.reboot,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    world.exit = ran.exitCode;
    state.said = ran.stdout.toString();
  }
);

Then('the worker reboots', (world) => {
  expect(existsSync(worker(world).rebooted)).toBe(true);
});

Then('the worker is not rebooted', (world) => {
  expect(existsSync(worker(world).rebooted)).toBe(false);
});

Then('the idle reboot says {string}', (world, text: string) => {
  expect(worker(world).said).toContain(text);
});
