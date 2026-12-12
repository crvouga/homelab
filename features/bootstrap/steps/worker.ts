import { expect } from 'bun:test';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { Database } from 'bun:sqlite';
import { dirname, join, resolve } from 'node:path';
import { lockedRunner } from '../../support/ansible';
import { steps, type DataTable } from '../../support/gherkin';
import { part, type BootstrapWorld } from './world';

export const worker = steps<BootstrapWorld>();
const { Given, When, Then } = worker;

const checkout = resolve(import.meta.dir, '../../..');
const MiB = 1024 * 1024;

// ── The T3 archive ───────────────────────────────────────────────────────

interface Member {
  name: string;
  content: string;
  /** Permission bits; absent for a link. */
  mode?: number;
}
const archive = part(() => ({
  released: undefined as Member | undefined,
  installed: undefined as Member | undefined,
  ran: undefined as SpawnSyncReturns<string> | undefined,
}));
const octal = (mode: number): number => parseInt(String(mode), 8);

/** Builds the archive and the installation the scenario describes in a
 * temporary directory and asks the verifier itself whether they match.
 */
const VERIFY = `
import importlib.util, io, json, os, sys, tarfile, tempfile
from pathlib import Path
spec = importlib.util.spec_from_file_location('verify', sys.argv[1])
module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
released, installed = json.loads(sys.argv[2]), json.loads(sys.argv[3])
with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary)
    archive = root / 'release.tar.gz'
    with tarfile.open(archive, 'w:gz') as target:
        data = released['content'].encode()
        entry = tarfile.TarInfo(released['name'])
        # Built by another user: never the identity of this installation.
        entry.uid = os.getuid() + 1234
        entry.gid = os.getgid() + 1234
        entry.mode = released['mode']
        entry.size = len(data)
        target.addfile(entry, io.BytesIO(data))
    (root / 'installed').mkdir()
    path = root / 'installed' / installed['name']
    if 'mode' in installed:
        path.write_bytes(installed['content'].encode())
        path.chmod(installed['mode'])
    else:
        (root / 'outside').write_bytes(installed['content'].encode())
        path.symlink_to(root / 'outside')
    print(json.dumps(module.verify(archive, root / 'installed')))`;

Given(
  'a release archive, built by another user, that holds {string} with the content {string} and the mode {int}',
  (world, name: string, content: string, mode: number) => {
    archive(world).released = { name, content, mode: octal(mode) };
  }
);

Given(
  'an installation that holds {string} with the content {string} and the mode {int}',
  (world, name: string, content: string, mode: number) => {
    archive(world).installed = { name, content, mode: octal(mode) };
  }
);

Given(
  'an installation that holds {string} as a link to a file outside it with the content {string}',
  (world, name: string, content: string) => {
    archive(world).installed = { name, content };
  }
);

When('the installation is verified against the archive', (world) => {
  const { released, installed } = archive(world);
  archive(world).ran = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      '-c',
      VERIFY,
      join(checkout, 'bootstrap/verify-t3-archive.py'),
      JSON.stringify(released),
      JSON.stringify(installed),
    ],
    { encoding: 'utf8', timeout: 10_000 }
  );
});

Then(
  /^the installation (matches|does not match) the archive$/,
  (world, verdict: string) => {
    const ran = archive(world).ran!;
    expect(ran.error).toBeUndefined();
    expect(ran.status).toBe(0);
    expect(JSON.parse(ran.stdout)).toBe(verdict === 'matches');
  }
);

// ── The disk guard ───────────────────────────────────────────────────────

interface Look {
  current: Record<string, number>;
  victim: [string, number] | null;
}
const guard = part((world) => ({
  root: world.directory('disk-guard-'),
  low: undefined as boolean | undefined,
  threshold: undefined as number | undefined,
  /** How much each service wrote since the guard last looked, if it did. */
  wrote: undefined as ((service: string) => number) | undefined,
  look: undefined as Look | undefined,
  newService: undefined as string | undefined,
}));

/** The guard's own selection, from its own reading of a cgroup tree. */
const DECIDE = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('guard', sys.argv[1])
guard = importlib.util.module_from_spec(spec); spec.loader.exec_module(guard)
current = guard.leaf_writes(sys.argv[2])
print(json.dumps({'current': current, 'victim': guard.choose_victim(json.loads(sys.argv[3]), current, sys.argv[4] == '1', int(sys.argv[5]))}))`;

function decide(world: BootstrapWorld, previous: Record<string, number>): Look {
  const { root, low, threshold } = guard(world);
  if (low === undefined || threshold === undefined)
    throw new Error('Say how full the disk is and what a runaway is.');
  const out = Bun.spawnSync([
    'python3',
    '-I',
    '-B',
    '-c',
    DECIDE,
    join(checkout, 'ansible/ubuntu/disk-guard.py'),
    root,
    JSON.stringify(previous),
    low ? '1' : '0',
    String(threshold),
  ]);
  expect(out.exitCode).toBe(0);
  return JSON.parse(out.stdout.toString()) as Look;
}

Given(
  'these services have written to disk since they started:',
  (world, table: DataTable) => {
    const rows = table.hashes() as { service: string; written: string }[];
    for (const { service, written } of rows) {
      mkdirSync(join(guard(world).root, service), { recursive: true });
      writeFileSync(
        join(guard(world).root, service, 'io.stat'),
        `259:0 rbytes=1 wbytes=${parseInt(written) * MiB} rios=1 wios=1\n`
      );
    }
  }
);

Given(
  "{string} has totals of its own that are not a service's",
  (world, slice: string) => {
    writeFileSync(
      join(guard(world).root, slice, 'io.stat'),
      'parent totals are ignored\n'
    );
  }
);

Given(
  'a service that wrote {int} MiB since the guard last looked is a runaway',
  (world, megabytes: number) => {
    guard(world).threshold = megabytes * MiB;
  }
);

Given(
  /^the disk (is below its floor of free space|has free space)$/,
  (world, space: string) => {
    guard(world).low = space !== 'has free space';
  }
);

Given(
  /^since the guard last looked, "([^"]*)" wrote (\d+) MiB and every other service (\d+) MiB$/,
  (world, service: string, megabytes: number, others: number) => {
    guard(world).wrote = (path) =>
      (path.endsWith(service) ? Number(megabytes) : Number(others)) * MiB;
  }
);

Given(
  /^since the guard last looked, every service wrote (\d+) MiB$/,
  (world, megabytes: number) => {
    guard(world).wrote = () => Number(megabytes) * MiB;
  }
);

When(/^the guard looks(?: for the first time)?$/, (world) => {
  const { wrote } = guard(world);
  // What the guard recorded last time: each total, less what was written since.
  const previous = wrote
    ? Object.fromEntries(
        Object.entries(decide(world, {}).current)
          .filter(([path]) => !path.endsWith(guard(world).newService ?? '\0'))
          .map(([path, total]) => [path, total - wrote(path)])
      )
    : {};
  guard(world).look = decide(world, previous);
});

Given(
  'the service {string} appeared since the last look',
  (world, service: string) => {
    guard(world).newService = service;
  }
);

Then('no service is chosen', (world) => {
  expect(guard(world).look!.victim).toBeNull();
});

Then(
  '{string} is chosen, having written {int} MiB',
  (world, service: string, megabytes: number) => {
    const { victim } = guard(world).look!;
    expect(victim?.[0]).toEndWith(service);
    expect(victim?.[1]).toBe(megabytes * MiB);
  }
);

// ── The T3 watchdog ──────────────────────────────────────────────────────

const watchdog = part((world) => ({
  directory: world.directory('t3-health-'),
  headless: false,
  /** The worker's session type is headless (t3code-headless.service). */
  server: false,
  session: true,
  desktop: false,
  owner: 'free',
  locked: false,
  healthy: false,
  running: '',
  installed: '',
  idle: true,
  /** The hours the recovery unit declares a restart is deferred at most. */
  deferral: undefined as number | undefined,
  output: '',
}));
const log = (world: BootstrapWorld): string =>
  join(watchdog(world).directory, 'calls');
const calls = (world: BootstrapWorld): string[] =>
  readFileSync(log(world), 'utf8').split('\n').filter(Boolean);
const marker = (world: BootstrapWorld): string =>
  join(watchdog(world).directory, 'personal-t3-restart-pending');

/** Runs the watchdog with a `systemctl`, `curl`, `sudo` and `python3` that
 * only record how they were called and answer as the scenario says, and an
 * installed app whose release is the one the scenario names.
 */
function watch(world: BootstrapWorld, apply = false): number {
  const state = watchdog(world);
  const { directory } = state;
  const stand = (name: string, body: string): void => {
    writeFileSync(
      join(directory, name),
      `#!/bin/sh\necho "${name} $*" >> ${log(world)}\n${body}\n`
    );
    chmodSync(join(directory, name), 0o755);
  };
  const exit = (yes: boolean): number => (yes ? 0 : 3);
  if (!existsSync(log(world))) writeFileSync(log(world), '');
  stand(
    'systemctl',
    [
      'case "$*" in',
      `  *"show app-com.t3tools.T3Code-fixture.scope -p ActiveState --value") if test -e "${directory}/stopped-scope"; then echo inactive; else echo deactivating; fi;;`,
      `  *"stop app-com.t3tools.T3Code-fixture.scope") touch "${directory}/stopped-scope";;`,
      `  *"t3code.service") exit ${exit(state.headless)};;`,
      `  *"is-enabled --quiet t3code-headless.service") exit ${exit(state.server)};;`,
      `  *"show --property=ExecStart --value t3code-headless.service") echo "{ path=/home/dev/.local/share/personal/tools/t3-${state.installed}-linux-x64/t3 ; argv[]=/home/dev/.local/share/personal/tools/t3-${state.installed}-linux-x64/t3 serve --mode web ; }";;`,
      `  *"is-active --quiet graphical-session.target") exit ${exit(state.session)};;`,
      `  *"start t3code-"*) touch "${directory}/service-started";;`,
      `  *is-active*) test -e "${directory}/service-started" || exit ${exit(state.desktop)};;`,
      'esac',
    ].join('\n')
  );
  stand(
    'curl',
    state.healthy
      ? `printf '%s' '{"environmentId":"e","serverVersion":"${state.running}"}'`
      : 'exit 28'
  );
  stand('sudo', '');
  stand('flock', `exit ${state.locked ? 1 : 0}`);
  stand(
    'python3',
    `case "$*" in
    *t3-listener.py) if test -e "${directory}/stopped-scope"; then echo free; else echo '${state.owner}'; fi ;;
    *) exit ${state.idle ? 0 : 1};;
  esac`
  );

  const app = join(directory, 'app');
  mkdirSync(app, { recursive: true });
  if (state.installed)
    writeFileSync(
      join(app, '.personal-fleet-version'),
      `T3-Code-${state.installed}-amd64.deb`
    );
  const ran = Bun.spawnSync(
    [
      '/bin/sh',
      join(checkout, 'ansible/ubuntu/t3-health.sh'),
      ...(apply ? ['--apply'] : []),
    ],
    {
      env: {
        PATH: `${directory}:/usr/bin:/bin`,
        XDG_RUNTIME_DIR: directory,
        HOME: directory,
        T3_DESKTOP_DIR: app,
        ...(state.deferral === undefined
          ? {}
          : { T3_RESTART_MAX_DEFERRAL_HOURS: String(state.deferral) }),
      },
    }
  );
  state.output = ran.stdout.toString();
  return ran.exitCode;
}

Given(
  /^the former upstream T3 server is (running|stopped)$/,
  (world, state: string) => {
    watchdog(world).headless = state === 'running';
  }
);

Given('the worker runs a headless session', (world) => {
  watchdog(world).server = true;
});

Given(
  /^the T3 server of the headless session is (running|stopped)$/,
  (world, state: string) => {
    watchdog(world).server = true;
    watchdog(world).desktop = state === 'running';
  }
);

Given('there is no graphical session', (world) => {
  watchdog(world).session = false;
});

Given(
  /^the T3 desktop service is (running|stopped)$/,
  (world, state: string) => {
    watchdog(world).desktop = state === 'running';
  }
);

Given(
  /^T3 (answers|does not answer) its health check$/,
  (world, answer: string) => {
    watchdog(world).healthy = answer === 'answers';
  }
);

Given(
  'T3 answers its health check as release {string}',
  (world, version: string) => {
    watchdog(world).healthy = true;
    watchdog(world).running = version;
  }
);

Given('the installed release is {string}', (world, version: string) => {
  watchdog(world).installed = version;
});

Given(/^T3 runs (no|an) agent turn$/, (world, turn: string) => {
  watchdog(world).idle = turn === 'no';
});

Given('a restart for the staged policy is pending', (world) => {
  writeFileSync(marker(world), '1800000000\n');
});

Given(
  'a restart for the staged policy has been pending for {int} hours',
  (world, hours: number) => {
    writeFileSync(
      marker(world),
      `${Math.floor(Date.now() / 1000) - hours * 3600}\n`
    );
  }
);

Given(
  'the recovery service defers a restart for {int} hours at most',
  (world, hours: number) => {
    watchdog(world).deferral = hours;
  }
);

Given(/^the watchdog has run (\d+) times?$/, (world, times: number) => {
  for (let run = 0; run < Number(times); run++) watch(world);
});

const watchdogLog = (world: BootstrapWorld): string =>
  join(watchdog(world).directory, '.local/state/personal/t3-watchdog.ndjson');

Given(
  'the watchdog restarted T3 for being unresponsive {int} seconds ago',
  (world, seconds: number) => {
    mkdirSync(join(watchdog(world).directory, '.local/state/personal'), {
      recursive: true,
    });
    const when = Math.floor(Date.now() / 1000) - seconds;
    writeFileSync(
      watchdogLog(world),
      `{"t":${when},"event":"restarted","cause":"unresponsive","failures":3,"seconds":2,"status":0}\n`
    );
  }
);

Then('a snapshot of the hung T3 was written', (world) => {
  const hangs = join(
    watchdog(world).directory,
    '.local/state/personal/t3-hangs'
  );
  const [first] = readdirSync(hangs);
  expect(first).toBeDefined();
  expect(existsSync(join(hangs, first!, 'summary'))).toBe(true);
  expect(existsSync(join(hangs, first!, 'pressure'))).toBe(true);
});

Then('the watchdog log records a {string} event', (world, event: string) => {
  expect(readFileSync(watchdogLog(world), 'utf8')).toContain(
    `"event":"${event}"`
  );
});

Then('the watchdog log records no {string} event', (world, event: string) => {
  expect(
    existsSync(watchdogLog(world))
      ? readFileSync(watchdogLog(world), 'utf8')
      : ''
  ).not.toContain(`"event":"${event}"`);
});

Given('the desktop listener belongs to {string}', (world, owner: string) => {
  watchdog(world).owner = owner;
});

Given('another desktop handoff holds the recovery lock', (world) => {
  watchdog(world).locked = true;
});

Given(
  'an interrupted handoff is stopping the former desktop scope after it released the port',
  (world) => {
    writeFileSync(
      join(watchdog(world).directory, 'personal-t3-desktop-handoff'),
      'app-com.t3tools.T3Code-fixture.scope\n'
    );
  }
);

When('sync resumes desktop recovery', (world) => {
  world.exit = watch(world, true);
});

When('the watchdog runs', (world) => {
  world.exit = watch(world);
});

When('the watchdog runs {int} times', (world, times: number) => {
  for (let run = 0; run < times; run++) world.exit = watch(world);
});

Then('it runs {string}', (world, command: string) => {
  expect(calls(world)).toContain(command);
});

Then('it does not run {string}', (world, command: string) => {
  expect(calls(world)).not.toContain(command);
});

Then(
  'it runs {string} before {string}',
  (world, first: string, second: string) => {
    const ran = calls(world);
    expect(ran).toContain(first);
    expect(ran.indexOf(first)).toBeLessThan(ran.indexOf(second));
  }
);

Then('it ran {string} {int} times', (world, command: string, times: number) => {
  expect(calls(world).filter((line) => line === command)).toHaveLength(times);
});

Then('it says {string}', (world, text: string) => {
  expect(watchdog(world).output).toContain(text);
});

Then(/^the pending restart is (kept|cleared)$/, (world, kept: string) => {
  expect(existsSync(marker(world))).toBe(kept === 'kept');
});

Then('it starts and restarts nothing', (world) => {
  expect(readFileSync(log(world), 'utf8')).not.toMatch(/start|restart/);
});

Then('it has restarted nothing', (world) => {
  expect(readFileSync(log(world), 'utf8')).not.toContain('restart');
});

// ── Whether T3 runs an agent turn ────────────────────────────────────────

const turns = part((world) => ({
  state: join(world.directory('t3-idle-'), 'statev2.sqlite'),
  output: '',
}));

Given(
  'T3 has recorded runs with these statuses:',
  (world, table: DataTable) => {
    const database = new Database(turns(world).state);
    database.run(
      'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT)'
    );
    for (const [index, status] of table.list().entries())
      database.run(
        'INSERT INTO orchestration_v2_projection_runs VALUES (?, ?)',
        [`run-${index}`, status]
      );
    database.close();
  }
);

Given('T3 keeps its state in a database without runs', (world) => {
  new Database(turns(world).state).close();
});

When('T3 is asked whether it runs an agent turn', (world) => {
  const ran = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      join(checkout, 'ansible/ubuntu/t3-idle.py'),
      '--state',
      turns(world).state,
    ],
    { encoding: 'utf8' }
  );
  world.exit = ran.status;
  turns(world).output = ran.stdout;
});

Given('T3 has recorded these runs:', (world, table: DataTable) => {
  const database = new Database(turns(world).state);
  database.run(
    'CREATE TABLE orchestration_v2_projection_runs (run_id TEXT, status TEXT, requested_at TEXT, completed_at TEXT, payload_json TEXT)'
  );
  for (const [index, run] of table.hashes().entries())
    database.run(
      'INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?, ?, ?)',
      [
        `run-${index}`,
        run['status']!,
        run['requested at']!,
        run['completed at'] || null,
        run['what the session holds']!,
      ]
    );
  database.close();
});

When('T3 is asked for its agent activity', (world) => {
  const ran = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      join(checkout, 'ansible/ubuntu/t3-idle.py'),
      '--state',
      turns(world).state,
      '--activity',
    ],
    { encoding: 'utf8' }
  );
  world.exit = ran.status;
  turns(world).output = ran.stdout;
});

Then('the answer is exactly:', (world, text: string) => {
  expect(JSON.parse(turns(world).output)).toEqual(JSON.parse(text));
});

Then('the answer does not say {string}', (world, text: string) => {
  expect(turns(world).output).not.toContain(text);
});

Then('the answer says {string}', (world, text: string) => {
  expect(turns(world).output).toContain(text);
});

const LOW = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('guard', sys.argv[1])
guard = importlib.util.module_from_spec(spec); spec.loader.exec_module(guard)
print(json.dumps(guard.low_paths({'/': int(sys.argv[2])}, {'/': float(sys.argv[3])}, int(sys.argv[4]), float(sys.argv[5]))))`;

When(
  /^the guard measures a filesystem with (\d+) MiB and ([\d.]+)% of its inodes free, against floors of (\d+) MiB and ([\d.]+)% of inodes$/,
  (world, free: string, inodes: string, floor: string, inodeFloor: string) => {
    const out = Bun.spawnSync([
      'python3',
      '-I',
      '-B',
      '-c',
      LOW,
      join(checkout, 'ansible/ubuntu/disk-guard.py'),
      String(Number(free) * MiB),
      inodes,
      String(Number(floor) * MiB),
      inodeFloor,
    ]);
    expect(out.exitCode).toBe(0);
    guard(world).low =
      (JSON.parse(out.stdout.toString()) as string[]).length > 0;
  }
);

Then(/^the filesystem is (above|below) its floors$/, (world, side: string) => {
  expect(guard(world).low).toBe(side === 'below');
});

const pressureGuard = part((world) => ({
  directory: world.directory('pressure-guard-'),
  memoryPsi: 0,
  cpuPsi: 0,
  scopes: [] as string[],
  decisions: 0,
  reaperRequests: 0,
  dryRun: false,
}));

Given(
  'these scopes hold memory in the worker cgroup tree:',
  (world, table: DataTable) => {
    const state = pressureGuard(world);
    for (const row of table.hashes()) {
      const { scope, memory, swap } = row;
      const path = join(state.directory, scope!);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, 'memory.current'), memory!);
      writeFileSync(join(path, 'memory.swap.current'), swap!);
      writeFileSync(join(path, 'cgroup.kill'), '');
      writeFileSync(join(path, 'rate'), row['bytes per second']!);
      writeFileSync(join(path, 'cpu'), row['cpu percent'] ?? '0');
      if (row['refaults per second'] !== undefined)
        writeFileSync(join(path, 'refaults'), row['refaults per second']);
      writeFileSync(join(path, 'io.pressure'), `full avg10=${row['io psi']}\n`);
      if (!state.scopes.includes(scope!)) state.scopes.push(scope!);
    }
  }
);

Given('host memory PSI is {int} percent', (world, percent: number) => {
  pressureGuard(world).memoryPsi = percent;
});

Given('the pressure guard is in dry-run mode', (world) => {
  pressureGuard(world).dryRun = true;
});

Given('host CPU PSI is {int} percent', (world, percent: number) => {
  pressureGuard(world).cpuPsi = percent;
});

When(
  'the guard samples host I\\/O PSI {string} every {int} seconds with {int} device bytes per second, threshold {int}, duration {int} and cooldown {int}',
  (
    world,
    psi: string,
    interval: number,
    rate: number,
    threshold: number,
    duration: number,
    cooldown: number
  ) => {
    const state = pressureGuard(world);
    const proc = join(state.directory, 'proc');
    mkdirSync(join(proc, 'pressure'), { recursive: true });
    writeFileSync(
      join(proc, 'pressure/memory'),
      `full avg10=${state.memoryPsi}`
    );
    writeFileSync(join(proc, 'pressure/cpu'), `full avg10=${state.cpuPsi}`);
    const simulation = `
import runpy, sys, json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
systemctl = patch('subprocess.run').start()
systemctl.return_value.returncode = 0
guard = runpy.run_path(sys.argv[1])['Guard']()
args = SimpleNamespace(**json.loads(sys.argv[2]))
args.proc, args.agent_tree = Path(args.proc), Path(args.agent_tree)
args.app_tree = args.cgroup_root = args.proc.parent
for i, psi in enumerate(args.psi):
    second = i * args.interval
    (args.proc / 'pressure/io').write_text(f'full avg10={psi}')
    for group in [args.cgroup_root, *(file.parent for file in args.app_tree.rglob('rate'))]:
        rate = args.rate if group == args.cgroup_root else int((group / 'rate').read_text())
        (group / 'io.stat').write_text(f'1:0 rbytes=0 wbytes={rate * second}')
        cpu = 0 if group == args.cgroup_root else int((group / 'cpu').read_text())
        (group / 'cpu.stat').write_text(f'usage_usec {cpu * 10000 * second}')
        if (group / 'refaults').exists():
            pages = int((group / 'refaults').read_text()) * second
            (group / 'memory.stat').write_text(f'workingset_refault_anon 0\\nworkingset_refault_file {pages}\\n')
    guard.sample(args,second)
for call in systemctl.call_args_list:
    assert call.args == (['/usr/bin/systemctl', '--no-block', 'start', 'personal-fleet-worktree-reaper.service'],)
`;
    const result = Bun.spawnSync([
      'python3',
      '-I',
      '-B',
      '-c',
      simulation,
      join(checkout, 'ansible/ubuntu/pressure-guard.py'),
      JSON.stringify({
        proc,
        agent_tree: join(state.directory, 'agents'),
        psi: psi.split(',').map(Number),
        interval,
        rate,
        threshold,
        cpu_threshold: 80,
        duration,
        cooldown,
        dry_run: state.dryRun,
        marker: null,
      }),
    ]);
    if (result.exitCode !== 0) {
      throw new Error(
        `pressure guard simulation failed: ${result.stderr.toString()}`
      );
    }
    const events = result.stdout
      .toString()
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { event: string; queued?: boolean });
    state.decisions = events.filter((e) => e.event === 'agent_pressure').length;
    state.reaperRequests = events.filter(
      (e) => e.event === 'worktree_reaper_request' && e.queued
    ).length;
  }
);

Then(
  'it makes {int} settled-worktree cleanup request(s)',
  (world, count: number) => {
    expect(pressureGuard(world).reaperRequests).toBe(count);
  }
);

Then(
  'it records {int} kills and only {string} receives a kill',
  (world, count: number, scope: string) => {
    const state = pressureGuard(world);
    expect(state.decisions).toBe(count);
    expect(
      state.scopes.filter(
        (name) =>
          readFileSync(join(state.directory, name, 'cgroup.kill'), 'utf8') ===
          '1'
      )
    ).toEqual(scope === 'none' ? [] : [scope]);
  }
);

// ── The exposure of the desktop app ──────────────────────────────────────

const exposure = part((world) => ({
  home: world.directory('t3-home-'),
  output: '',
}));
const desktopSettings = (world: BootstrapWorld) =>
  join(exposure(world).home, 'userdata', 'desktop-settings.json');
const serviceEnvironment = (world: BootstrapWorld) =>
  join(exposure(world).home, 'service.env');

Given('the desktop settings are:', (world, text: string) => {
  mkdirSync(join(exposure(world).home, 'userdata'), { recursive: true });
  writeFileSync(desktopSettings(world), text);
});

Given('the desktop settings hold {string}', (world, text: string) => {
  mkdirSync(join(exposure(world).home, 'userdata'), { recursive: true });
  writeFileSync(desktopSettings(world), text);
});

Given('the T3 service environment is:', (world, text: string) => {
  writeFileSync(serviceEnvironment(world), `${text}\n`);
});

When('the exposure is set before the app starts', (world) => {
  const ran = spawnSync(
    'python3',
    [
      '-I',
      '-B',
      join(checkout, 'ansible/ubuntu/t3-local-only.py'),
      '--home',
      exposure(world).home,
    ],
    { encoding: 'utf8' }
  );
  world.exit = ran.status;
  exposure(world).output = ran.stdout;
  expect(ran.status).toBe(0);
});

Then('the desktop settings become:', (world, text: string) => {
  expect(JSON.parse(readFileSync(desktopSettings(world), 'utf8'))).toEqual(
    JSON.parse(text)
  );
});

Then('the desktop settings still hold {string}', (world, text: string) => {
  expect(readFileSync(desktopSettings(world), 'utf8')).toBe(text);
});

Then('the T3 service environment becomes:', (world, text: string) => {
  expect(readFileSync(serviceEnvironment(world), 'utf8')).toBe(`${text}\n`);
});

Then('it reports:', (world, text: string) => {
  expect(JSON.parse(exposure(world).output)).toEqual(JSON.parse(text));
});

// ── The renderer subgroup of the desktop app ─────────────────────────────

const DESKTOP_GROUP = '/app.slice/t3code-desktop.service';
const renderers = part((world) => ({
  cgroups: world.directory('t3-cgroups-'),
  mainPid: '',
  proc: world.directory('t3-proc-'),
}));
const desktopUnit = (world: BootstrapWorld) =>
  join(renderers(world).cgroups, DESKTOP_GROUP);

Given(
  "the desktop app's subgroup holds these processes:",
  (world, table: DataTable) => {
    const app = join(desktopUnit(world), 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(desktopUnit(world), 'cgroup.subtree_control'), '');
    const rows = table.hashes();
    writeFileSync(
      join(app, 'cgroup.procs'),
      rows.map((row) => `${row['pid']}\n`).join('')
    );
    for (const row of rows) {
      const process = join(renderers(world).proc, row['pid']!);
      mkdirSync(process);
      writeFileSync(
        join(process, 'cmdline'),
        `${row['arguments']!.replaceAll('\\0', '\0')}\0`
      );
      writeFileSync(join(process, 'cgroup'), `0::${DESKTOP_GROUP}/app\n`);
    }
  }
);

Given(
  'process {int} now runs in the application scope of the app',
  (world, pid: number) => {
    writeFileSync(
      join(renderers(world).proc, String(pid), 'cgroup'),
      `0::/app.slice/app-com.t3tools.T3Code-${pid}.scope\n`
    );
  }
);

Given(
  'GNOME moved the managed desktop with main PID {int} into its application scope',
  (world, pid: number) => {
    const state = renderers(world);
    state.mainPid = String(pid);
    const group = `/app.slice/app-com.t3tools.T3Code-${pid}.scope`;
    const directory = join(state.cgroups, group);
    mkdirSync(directory, { recursive: true });
    const original = join(desktopUnit(world), 'app/cgroup.procs');
    const members = readFileSync(original, 'utf8');
    writeFileSync(original, '');
    writeFileSync(join(directory, 'cgroup.procs'), members);
    for (const member of members.trim().split('\n'))
      writeFileSync(join(state.proc, member, 'cgroup'), `0::${group}\n`);
  }
);

When(
  'the renderer limits of {int} MiB high and {int} MiB max are applied',
  (world, high: number, maximum: number) => {
    const ran = spawnSync(
      'python3',
      [
        '-I',
        '-B',
        join(checkout, 'ansible/ubuntu/t3-renderers.py'),
        DESKTOP_GROUP,
        String(high),
        String(maximum),
        '--cgroup-root',
        renderers(world).cgroups,
        '--proc',
        renderers(world).proc,
        '--main-pid',
        renderers(world).mainPid,
      ],
      { encoding: 'utf8' }
    );
    expect(ran.stderr).toBe('');
    expect(ran.status).toBe(0);
  }
);

const moved = (world: BootstrapWorld): string[] => {
  const procs = join(desktopUnit(world), 'renderers', 'cgroup.procs');
  return existsSync(procs)
    ? readFileSync(procs, 'utf8').split('\n').filter(Boolean)
    : [];
};

Then(
  'the renderers subgroup holds {int} and {int}',
  (world, first: number, second: number) => {
    expect(moved(world)).toEqual([String(first), String(second)]);
  }
);

Then('the renderers subgroup holds no process', (world) => {
  expect(moved(world)).toEqual([]);
});

Then(
  'the renderers subgroup has memory.high {int} and memory.max {int}',
  (world, high: number, maximum: number) => {
    const group = join(desktopUnit(world), 'renderers');
    expect(readFileSync(join(group, 'memory.high'), 'utf8')).toBe(String(high));
    expect(readFileSync(join(group, 'memory.max'), 'utf8')).toBe(
      String(maximum)
    );
  }
);

Then(
  "the desktop app's unit has the memory controller enabled for its subgroups",
  (world) => {
    expect(
      readFileSync(join(desktopUnit(world), 'cgroup.subtree_control'), 'utf8')
    ).toBe('+memory');
  }
);

const launcherMigration = part((world) => ({
  home: world.directory('legacy-launchers-'),
}));
const legacyLauncher = (world: BootstrapWorld): string =>
  join(
    launcherMigration(world).home,
    '.local/share/personal/fleet/agent-commands'
  );

Given('the old launcher path is missing', () => {});
Given(
  'the old launcher path is a symlink to {string}',
  (world, target: string) => {
    const path = legacyLauncher(world);
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path);
  }
);
Given(
  'the old launcher path is a file containing {string}',
  (world, content: string) => {
    const path = legacyLauncher(world);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
);

When('worker launcher cleanup runs twice', async (world) => {
  const { home } = launcherMigration(world);
  const playbook = join(home, 'migration.yml');
  writeFileSync(
    playbook,
    JSON.stringify([
      {
        name: 'Retire launchers in the disposable worker home',
        hosts: 'localhost',
        connection: 'local',
        gather_facts: false,
        vars: { development_home: home },
        tasks: [
          {
            'ansible.builtin.import_tasks': join(
              checkout,
              'ansible/ubuntu/tasks/retire-agent-launchers.yml'
            ),
          },
        ],
      },
    ])
  );
  const run = lockedRunner(home);
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await run(['ansible-playbook', playbook], {
      timeoutMs: 40_000,
    });
    if (!result.ok)
      throw new Error([result.reason, result.stdout, result.stderr].join('\n'));
    if (attempt === 1) expect(result.stdout).toContain('changed=0');
  }
});

Then('the old launcher path remains missing', (world) => {
  expect(
    lstatSync(legacyLauncher(world), { throwIfNoEntry: false })
  ).toBeUndefined();
});
Then(
  'the old launcher path remains a symlink to {string}',
  (world, target: string) => {
    expect(readlinkSync(legacyLauncher(world))).toBe(target);
  }
);
Then(
  'the old launcher path remains a file containing {string}',
  (world, content: string) => {
    expect(readFileSync(legacyLauncher(world), 'utf8')).toBe(content);
  }
);
