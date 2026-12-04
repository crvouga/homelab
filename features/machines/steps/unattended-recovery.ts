import { expect } from 'bun:test';
import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { unattendedRecoveryCheck } from '../../../src/unattended-recovery';
import { machines, temporary, type MachinesWorld } from './world';

const { Given, When, Then } = machines;

interface WatchdogFixture {
  dir: string;
  stateFile: string;
  logFile: string;
  uptimeFile: string;
  now: number;
  backendState: string;
  online: boolean;
  hasRoute: boolean;
  inContainer: boolean;
  actions: string[];
}

const fixtures = new WeakMap<MachinesWorld, WatchdogFixture>();

async function ensureFixture(world: MachinesWorld): Promise<WatchdogFixture> {
  const existing = fixtures.get(world);
  if (existing) return existing;
  const dir = await temporary(world, 'homelab-conn-watchdog-');
  const fixture: WatchdogFixture = {
    dir,
    stateFile: join(dir, 'state.json'),
    logFile: join(dir, 'actions.log'),
    uptimeFile: join(dir, 'uptime'),
    now: 1_700_000_000,
    backendState: 'Running',
    online: true,
    hasRoute: true,
    inContainer: false,
    actions: [],
  };
  fixtures.set(world, fixture);
  return fixture;
}

When('the unattended recovery of the worker is checked', async (world) => {
  world.checks = [await unattendedRecoveryCheck(world.commands.run)];
});

Then(
  'the summary of the check contains {string}',
  (world, expected: string) => {
    expect(world.check?.summary).toContain(expected);
  }
);

Given(
  'a connectivity watchdog state from {int} minutes ago',
  async (world, minutesAgo: number) => {
    const f = await ensureFixture(world);
    await writeFile(
      f.stateFile,
      JSON.stringify({
        firstOfflineAt: f.now - minutesAgo * 60,
        lastRestartAt: null,
      })
    );
  }
);

Given(
  'Tailscale reports BackendState {string} and Online {word}',
  async (world, backendState: string, onlineWord: string) => {
    const f = await ensureFixture(world);
    f.backendState = backendState;
    f.online = onlineWord === 'true';
  }
);

Given('the worker has no default route', async (world) => {
  const f = await ensureFixture(world);
  f.hasRoute = false;
});

Given('the worker runs inside a container', async (world) => {
  const f = await ensureFixture(world);
  f.inContainer = true;
});

async function writeScript(
  dir: string,
  name: string,
  body: string
): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

When(
  'the connectivity watchdog runs with uptime {int} minutes',
  async (world, uptimeMinutes: number) => {
    const f = await ensureFixture(world);
    await writeFile(f.uptimeFile, `${uptimeMinutes * 60}.00 0.00\n`);
    const tailscalePayload = JSON.stringify({
      BackendState: f.backendState,
      Self: { Online: f.online },
    });
    const tsCmd = await writeScript(
      f.dir,
      'tailscale-status.sh',
      `printf '%s' '${tailscalePayload}'`
    );
    const systemctlCmd = await writeScript(
      f.dir,
      'systemctl.sh',
      `if [ "$1" = "is-enabled" ] && [ "$2" = "NetworkManager.service" ]; then exit 0; fi
if [ "$1" = "restart" ]; then echo "restart:$2" >> "${f.logFile}"; exit 0; fi
exit 1`
    );
    const ipCmd = await writeScript(
      f.dir,
      'ip.sh',
      f.hasRoute ? 'echo "default via 192.0.2.1 dev eth0"' : 'exit 0'
    );
    const virtCmd = await writeScript(
      f.dir,
      'detect-virt.sh',
      f.inContainer ? 'echo docker; exit 0' : 'echo none; exit 1'
    );
    const rebootCmd = await writeScript(
      f.dir,
      'reboot.sh',
      `echo "reboot" >> "${f.logFile}"`
    );
    const script = join(
      import.meta.dir,
      '../../../ansible/ubuntu/connectivity-watchdog.py'
    );
    const proc = Bun.spawnSync(
      [
        '/usr/bin/python3',
        '-I',
        '-B',
        script,
        '--state',
        f.stateFile,
        '--restart-after-minutes',
        '5',
        '--reboot-after-minutes',
        '30',
        '--min-uptime-minutes',
        '60',
        '--uptime',
        f.uptimeFile,
        '--now',
        String(f.now),
        '--tailscale-status-command',
        tsCmd,
        '--systemctl',
        systemctlCmd,
        '--ip-command',
        ipCmd,
        '--detect-virt-command',
        virtCmd,
        '--reboot-command',
        rebootCmd,
      ],
      { stdout: 'pipe', stderr: 'pipe' }
    );
    expect(proc.exitCode).toBe(0);
    const raw = await readFile(f.logFile, 'utf8').catch(() => '');
    f.actions = raw
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  }
);

Then('the connectivity watchdog takes no recovery action', (world) => {
  const f = fixtures.get(world);
  expect(f?.actions).toEqual([]);
});

Then('the connectivity watchdog restarts {string}', (world, unit: string) => {
  const f = fixtures.get(world);
  expect(f?.actions).toContain(`restart:${unit}`);
});

Then('the connectivity watchdog does not reboot', (world) => {
  const f = fixtures.get(world);
  expect(f?.actions).not.toContain('reboot');
});

Then('the connectivity watchdog reboots the worker', (world) => {
  const f = fixtures.get(world);
  expect(f?.actions).toContain('reboot');
});
