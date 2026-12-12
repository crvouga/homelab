import policy from '../../ansible/ubuntu/policy.json';
import { userInfo } from 'node:os';
import { agentMemoryHighPercent, threshold } from '../worker-sizing';
import { diskGcReportCheck, readDiskGcReport } from '../disk-gc-report';
import type { Check, Runner } from '../types';

const AGENT_DROP_IN =
  '/etc/systemd/user/t3code-.scope.d/60-personal-fleet.conf';
const GUARDS = {
  'systemd-oomd.service': 'OOMD_INACTIVE',
  'personal-fleet-pressure-guard.service': 'PRESSURE_GUARD_INACTIVE',
  'personal-fleet-disk-guard.service': 'DISK_GUARD_INACTIVE',
  'personal-fleet-agent-limits.path': 'AGENT_LIMIT_OVERRIDDEN',
  'personal-fleet-worktree-reaper.timer': 'WORKTREE_REAPER_INACTIVE',
  'personal-fleet-disk-gc.timer': 'DISK_GC_TIMER_MISSING',
};
const PRESSURE_POLICY_REMEDY =
  'Run homelab converge to restore pressure policy for the worker user service and agent slices. The policy reload applies to active agents. Inspect user.control or system.control overrides if pressure killing remains enabled; retrying an agent does not repair the policy.';
const MIB = 1024 * 1024;

/** `systemctl show` prints one `Key=value` line per property. `infinity` is
 * above every finite cap. A missing property does not admit. */
function tasksAdmit(stdout: string, floor: number): boolean {
  const blocks = stdout
    .trim()
    .split(/\n\s*\n/)
    .filter((block) => block.trim());
  if (!blocks.length) return false;
  return blocks.every((block) => {
    const value = /^TasksMax=(.*)$/m.exec(block)?.[1]?.trim();
    if (value === 'infinity') return true;
    const tasks = Number(value);
    return Number.isSafeInteger(tasks) && tasks >= floor;
  });
}

/** Byte caps a slice drop-in writes as `<mib * percent / 100>M`. */
function sliceBytes(mib: number, percent: number): number {
  return Math.floor((mib * percent) / 100) * MIB;
}

function limitFailure(detail: string): [string, string] {
  return [
    'AGENT_LIMIT_OVERRIDDEN',
    detail +
      '. Run converge to restore the declared limits, then inspect higher-priority drop-ins if the check still fails.',
  ];
}

// Only numeric limits and systemd's infinity sentinel may leave the probe.
function measuredLimit(value: string | undefined): string {
  return value && /^(?:[0-9]{1,20}|infinity)$/.test(value)
    ? value
    : 'unavailable';
}

type AgentSliceLimits = typeof policy.resourceSafety.agentSlice;

function memTotalMiB(stdout: string): number {
  return Math.floor(Number(/^MemTotal:\s+(\d+) kB$/m.exec(stdout)?.[1]) / 1024);
}

function limitMismatch(
  unit: string,
  fields: Record<string, string>,
  expected: Record<string, number>
): [string, string] | undefined {
  for (const [key, value] of Object.entries(expected)) {
    if (Number(fields[key]) !== value)
      return limitFailure(
        `${unit} ${key} expected ${value}, observed ${measuredLimit(fields[key])}`
      );
  }
  return undefined;
}

function pressureAuto(stdout: string): boolean {
  return stdout
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .every((mode) => mode === 'auto');
}

async function ancestorTasks(
  run: Runner,
  limits: AgentSliceLimits
): Promise<[string, string] | undefined> {
  const [parent, login] = await Promise.all([
    run([
      'systemctl',
      '--user',
      'show',
      '--property=TasksMax',
      'app-t3code.slice',
    ]),
    run([
      'systemctl',
      'show',
      '--property=TasksMax',
      '--',
      `user-${userInfo().uid}.slice`,
    ]),
  ]);
  for (const [unit, result, floor] of [
    ['app-t3code.slice', parent, limits.tasks],
    ['user slice', login, limits.userTasksMax],
  ] as const) {
    if (!result.ok || !tasksAdmit(result.stdout, floor))
      return limitFailure(
        `${unit} TasksMax expected at least ${floor}, observed ${measuredLimit(result.ok ? /^TasksMax=(.*)$/m.exec(result.stdout)?.[1] : undefined)}`
      );
  }
  return undefined;
}

async function applicationSwap(
  run: Runner,
  limits: AgentSliceLimits
): Promise<[string, string] | undefined> {
  const shown = await run([
    'systemctl',
    '--user',
    'show',
    'app.slice',
    '--property=MemorySwapMax',
    '--value',
  ]);
  return limitMismatch(
    'app.slice',
    { MemorySwapMax: shown.ok ? shown.stdout.trim() : '' },
    { MemorySwapMax: limits.swapMiB * MIB }
  );
}

/** A running per-server slice must match the thread budget. None running passes. */
async function serverSlices(
  run: Runner,
  mib: number,
  limits: AgentSliceLimits
): Promise<[string, string] | undefined> {
  const shown = await run([
    'systemctl',
    '--user',
    'show',
    '--property=MemoryHigh,MemoryMax,MemorySwapMax,TasksMax',
    'app-t3code-agents-*.slice',
  ]);
  if (!shown.ok)
    return limitFailure(
      'Per-server slice limits could not be read from the user manager'
    );
  if (!shown.stdout.trim()) return undefined;
  const expected = {
    MemoryHigh: sliceBytes(mib, limits.threadHighPercent),
    MemoryMax: sliceBytes(mib, limits.threadMaxPercent),
    MemorySwapMax: limits.swapMiB * MIB,
    TasksMax: limits.tasks,
  };
  for (const block of shown.stdout.trim().split(/\n\s*\n/)) {
    const fields = Object.fromEntries(
      block.split('\n').map((line) => line.split('='))
    );
    const mismatch = limitMismatch('Per-server slice', fields, expected);
    if (mismatch) return mismatch;
  }
  return undefined;
}

/** A failure code and remedy, or undefined when the probe passes. */
type Probe = (run: Runner) => Promise<[string, string] | undefined>;

const guardsRunning: Probe = async (run) => {
  for (const [unit, code] of Object.entries(GUARDS)) {
    const active = await run(['systemctl', 'is-active', unit]);
    if (!active.ok || active.stdout.trim() !== 'active')
      return [
        code,
        `${unit} is not running. Reapply converge; runaway memory or disk use is unguarded until then.`,
      ];
  }
  const guard = await run([
    'systemctl',
    'show',
    'personal-fleet-pressure-guard.service',
    '--property=ExecStart',
    '--value',
  ]);
  if (guard.ok && guard.stdout.includes('--dry-run'))
    return [
      'PRESSURE_GUARD_DRY_RUN',
      'The pressure guard only logs what it would stop, so sustained CPU, I/O or reclaim stalls are never relieved. Reapply converge; it removes drop-ins that change the guard.',
    ];
  const reaper = await run([
    'systemctl',
    'show',
    'personal-fleet-worktree-reaper.service',
    '--property=Result',
    '--value',
  ]);
  if (!reaper.ok || reaper.stdout.trim() !== 'success')
    return [
      'WORKTREE_REAPER_FAILED',
      'Inspect journalctl -u personal-fleet-worktree-reaper.service for the last cleanup result.',
    ];
  const timer = await run([
    'systemctl',
    'is-enabled',
    'personal-fleet-disk-gc.timer',
  ]);
  if (!timer.ok || timer.stdout.trim() !== 'enabled')
    return [
      'DISK_GC_TIMER_MISSING',
      'Run converge for this worker to enable its hourly disk GC timer.',
    ];
  return diskGcRecent(run);
};

async function timerTimestamp(run: Runner, kind: string, field: string) {
  const result = await run([
    'busctl',
    'get-property',
    'org.freedesktop.systemd1',
    '/org/freedesktop/systemd1/unit/personal_2dfleet_2ddisk_2dgc_2etimer',
    'org.freedesktop.systemd1.' + kind,
    field,
  ]);
  return result.ok
    ? Number(/^t (\d+)$/.exec(result.stdout.trim())?.[1]) / 1000000
    : NaN;
}

const diskGcRecent: Probe = async (run) => {
  const last = await timerTimestamp(run, 'Timer', 'LastTriggerUSec');
  const since =
    last === 0
      ? await timerTimestamp(run, 'Unit', 'ActiveEnterTimestamp')
      : last;
  const clock = await run(['date', '+%s']);
  const service = await run([
    'systemctl',
    'show',
    'personal-fleet-disk-gc.service',
    '--property=Result',
    '--value',
  ]);
  const age = Number(clock.stdout.trim()) - since;
  if (
    !clock.ok ||
    !service.ok ||
    service.stdout.trim() !== 'success' ||
    !(age >= 0 && age <= 7200)
  )
    return [
      'DISK_GC_RUN_STALE',
      'Inspect the disk GC service journal and run converge for this worker.',
    ];
  const budget = await run([
    'systemctl',
    'show',
    '--property=MemoryMax',
    '--',
    'personal-fleet-disk-gc.service',
  ]);
  if (
    !budget.ok ||
    budget.stdout.trim() !==
      `MemoryMax=${policy.resourceSafety.diskGcMemoryMaxMiB * MIB}`
  )
    return [
      'DISK_GC_MEMORY_POLICY_STALE',
      'Run homelab converge to restore the bounded Git maintenance memory budget. Inspect service drop-ins if the effective limit still differs.',
    ];
  return undefined;
};

const memoryReserved: Probe = async (run) => {
  const show = (property: string, unit: string) =>
    run(['systemctl', 'show', `--property=${property}`, '--', unit]);
  const [user, root, service, memory] = await Promise.all([
    show('MemoryMax', 'user.slice'),
    show('ManagedOOMSwap', '-.slice'),
    show('ManagedOOMMemoryPressure', `user@${userInfo().uid}.service`),
    run(['cat', '/proc/meminfo']),
  ]);
  const limit = Number(/^MemoryMax=(\d+)$/m.exec(user.stdout)?.[1]);
  const physical =
    Number(/^MemTotal:\s+(\d+) kB$/m.exec(memory.stdout)?.[1]) * 1024;
  const ok =
    user.ok &&
    root.ok &&
    memory.ok &&
    limit > 0 &&
    limit < physical &&
    /^ManagedOOMSwap=kill$/m.test(root.stdout);
  if (!ok)
    return [
      'MEMORY_RESERVE_MISSING',
      'User workloads are not capped below physical memory, or swap exhaustion is unmanaged. Reapply converge.',
    ];
  return service.ok && /^ManagedOOMMemoryPressure=auto$/m.test(service.stdout)
    ? undefined
    : ['AGENT_PRESSURE_KILL_ENABLED', PRESSURE_POLICY_REMEDY];
};

const agentsBounded: Probe = async (run) => {
  for (const path of [
    AGENT_DROP_IN,
    '/etc/systemd/user/t3code-codex-.scope.d/60-personal-fleet.conf',
    '/usr/local/lib/personal-fleet-agent-tool/agent-tool.bash',
    '/usr/local/lib/personal-fleet-agent-tool/agent-tool.py',
    '/usr/local/lib/personal-fleet-agent-tool/agent-tool-policy.json',
  ]) {
    if (!(await run(['test', '-f', path])).ok)
      return [
        'AGENT_MEMORY_LIMIT_MISSING',
        'Run homelab converge to install shared-provider protection and shell tool memory admission.',
      ];
  }
  const scopes = await run([
    'systemctl',
    '--user',
    'show',
    't3code-codex-*.scope',
    '--property=MemoryMax,MemoryMin',
  ]);
  if (!scopes.ok)
    return limitFailure(
      'Shared provider scope limits could not be read from the user manager'
    );
  const reserve = policy.resourceSafety.agentTool.providerReserveMiB * MIB;
  for (const line of scopes.stdout.trim().split('\n')) {
    const [key, raw] = line.split('=');
    const value = measuredLimit(raw);
    if (key === 'MemoryMax' && value !== 'infinity')
      return limitFailure(
        `Shared provider scope MemoryMax expected infinity, observed ${value}`
      );
    if (
      key === 'MemoryMin' &&
      !(Number(value) >= reserve || value === 'infinity')
    )
      return limitFailure(
        `Shared provider scope MemoryMin expected at least ${reserve}, observed ${value}`
      );
  }
  return agentScopesBounded(run);
};

const SIZE_UNITS: Record<string, number> = { K: 1024, M: MIB, G: 1024 * MIB };

/** Bytes of a systemd size such as `2G`, or of a percentage of `mib`. */
function declaredBytes(declared: string, mib: number): number {
  const share = /^(\d+)%$/.exec(declared);
  if (share) return Math.floor((mib * MIB * Number(share[1])) / 100);
  const size = /^(\d+)([KMG])$/.exec(declared);
  return Number(size![1]) * SIZE_UNITS[size![2]!]!;
}

/** systemd scales a percentage from the page-aligned memory it measures, so a
 * limit may differ from MemTotal's share by a page or two. */
const SCALING_TOLERANCE = MIB;

/** Running agent scopes (`t3code-*.scope`) must carry the limits the drop-in
 * declares, as the user manager reports them: the reclaim line for the
 * worker's size (a Claude scope running a full development stack reclaims
 * constantly under a share that suits a small worker), the hard cap and the
 * swap cap. A scope created after the drop-in changed, or one a local
 * drop-in or `systemctl set-property` still overrides, shows here. The shared
 * provider scope's own cap is checked by its probe. None running passes. */
async function agentScopesBounded(
  run: Runner
): Promise<[string, string] | undefined> {
  const [scopes, memory] = await Promise.all([
    run([
      'systemctl',
      '--user',
      'show',
      't3code-*.scope',
      '--property=Id,MemoryHigh,MemoryMax,MemorySwapMax',
    ]),
    run(['cat', '/proc/meminfo']),
  ]);
  if (!scopes.ok)
    return limitFailure(
      'Agent scope limits could not be read from the user manager'
    );
  const mib = memTotalMiB(memory.stdout);
  if (!memory.ok || !Number.isFinite(mib))
    return limitFailure('Worker memory size could not be measured');
  const risk = policy.resourceSafety;
  const high = agentMemoryHighPercent(mib);
  for (const block of scopes.stdout.trim().split(/\n\s*\n/)) {
    if (!block.trim()) continue;
    const fields: Record<string, string> = Object.fromEntries(
      block.split('\n').map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1).trim()];
      })
    );
    const id = fields['Id'] ?? 'an agent scope';
    const shared = /^t3code-codex-/.test(id);
    const expected: [string, string, number][] = [
      ['MemoryHigh', `${high}%`, declaredBytes(`${high}%`, mib)],
      ...(shared
        ? []
        : ([
            [
              'MemoryMax',
              risk.agentMemoryMax,
              declaredBytes(risk.agentMemoryMax, mib),
            ],
            [
              'MemorySwapMax',
              risk.agentSwapMax,
              declaredBytes(risk.agentSwapMax, mib),
            ],
          ] as [string, string, number][])),
    ];
    for (const [property, declared, bytes] of expected) {
      const value = measuredLimit(fields[property]);
      if (
        !/^\d+$/.test(value) ||
        Math.abs(Number(value) - bytes) > SCALING_TOLERANCE
      )
        return limitFailure(
          `Agent scope ${id.replace(/[^\w.@:-]/g, '')} ${property} expected ${declared} (${bytes}), observed ${value}`
        );
    }
  }
  return undefined;
}

const agentSliceBounded: Probe = async (run) => {
  const [slice, memory] = await Promise.all([
    run([
      'systemctl',
      '--user',
      'show',
      'app-t3code-agents.slice',
      '--property=LoadState,MemoryHigh,MemoryMax,MemorySwapMax,TasksMax,CPUWeight,IOWeight,ManagedOOMMemoryPressure',
    ]),
    run(['cat', '/proc/meminfo']),
  ]);
  const fields = Object.fromEntries(
    slice.stdout
      .trim()
      .split('\n')
      .map((line) => line.split('='))
  );
  if (!slice.ok || fields['LoadState'] !== 'loaded')
    return [
      'AGENT_SLICE_MISSING',
      'Run converge and verify T3 uses app-t3code-agents.slice.',
    ];
  const threads = await run([
    'systemctl',
    '--user',
    'show',
    'app-t3code-agents-*.slice',
    '--property=ManagedOOMMemoryPressure',
    '--value',
  ]);
  if (
    fields['ManagedOOMMemoryPressure'] !== 'auto' ||
    !threads.ok ||
    !pressureAuto(threads.stdout)
  )
    return ['AGENT_PRESSURE_KILL_ENABLED', PRESSURE_POLICY_REMEDY];
  const mib = memTotalMiB(memory.stdout);
  const limits = policy.resourceSafety.agentSlice;
  if (!memory.ok || !Number.isFinite(mib))
    return limitFailure('Worker memory size could not be measured');
  const mismatch = limitMismatch('app-t3code-agents.slice', fields, {
    MemoryHigh: sliceBytes(mib, limits.highPercent),
    MemoryMax: sliceBytes(mib, limits.maxPercent),
    MemorySwapMax: limits.swapMiB * MIB,
    TasksMax: limits.tasks,
    CPUWeight: limits.weight,
    IOWeight: limits.weight,
  });
  return (
    mismatch ??
    (await applicationSwap(run, limits)) ??
    (await ancestorTasks(run, limits)) ??
    serverSlices(run, mib, limits)
  );
};

const swapActive: Probe = async (run) => {
  // /proc/swaps, not swapon: /usr/sbin is not on the remote worker PATH.
  const swaps = await run(['cat', '/proc/swaps']);
  const rows = swaps.stdout
    .trim()
    .split('\n')
    .slice(1)
    .map((line) => line.trim().split(/\s+/));
  if (!swaps.ok || !rows.length)
    return [
      'SWAP_MISSING',
      'Reapply converge with enough free disk for overflow swap.',
    ];
  const zram = policy.resourceSafety.zram;
  const priority = (row: string[]) => Number(row[4]);
  const primary = rows.find((row) => row[0] === '/dev/zram0');
  if (
    !primary ||
    priority(primary) !== zram.priority ||
    rows.some((row) => row !== primary && priority(row) >= zram.priority)
  )
    return [
      'ZRAM_PRIORITY_MISMATCH',
      'Run converge and inspect dev-zram0.swap and the priority of the disk swap.',
    ];
  const tuning = await run([
    'cat',
    '/proc/sys/vm/swappiness',
    '/proc/sys/vm/page-cluster',
  ]);
  if (
    !tuning.ok ||
    tuning.stdout.trim() !== [zram.swappiness, zram.pageCluster].join('\n')
  )
    return [
      'ZRAM_RECLAIM_MISMATCH',
      'Run converge to restore the reclaim settings for compressed swap.',
    ];
  return undefined;
};

/** The disk guard's floor scales with the filesystem
 * (`sizing.thresholds.diskGuardFloor`); one of unknown size gets the upper
 * bound. */
const diskAboveFloor =
  (path: string): Probe =>
  async (run) => {
    const df = await run(['df', '--output=avail,size', '-B1', path]);
    const [free, size] = (df.stdout.trim().split('\n').at(-1) ?? '')
      .trim()
      .split(/\s+/)
      .map(Number);
    if (!df.ok || free === undefined || !Number.isSafeInteger(free))
      return ['DISK_FREE_UNREADABLE', `Free space on ${path} is unreadable.`];
    const floor = threshold(
      'diskGuardFloor',
      size !== undefined && Number.isSafeInteger(size)
        ? Math.floor(size / MIB)
        : Number.MAX_SAFE_INTEGER
    );
    if (free >= floor * MIB) return undefined;
    return [
      'DISK_FREE_BELOW_FLOOR',
      `${path} has ${Math.floor(free / MIB)} MiB free, under the ${floor} MiB floor. The disk GC already removed idle build output and caches; remove stale worktrees or data, or run "sudo systemctl start personal-fleet-disk-gc.service" and read its journal.`,
    ];
  };

/** Free space cannot show this: /tmp is RAM-backed with a per-user quota, so a
 * write fails while the filesystem still reports room. Probe a real 1 MiB write.
 */
const tmpWritable: Probe = async (run) =>
  (
    await run([
      'sh',
      '-c',
      'f=$(mktemp /tmp/personal-fleet-probe.XXXXXX) || exit 1; head -c 1048576 /dev/zero >"$f"; s=$?; rm -f -- "$f"; exit "$s"',
    ])
  ).ok
    ? undefined
    : [
        'TMP_QUOTA_EXHAUSTED',
        'This user cannot write to /tmp (full, or its per-user quota is used up), so agents and builds fail. The guard never deletes files; remove stale caches and scratch directories under /tmp.',
      ];

/** Measured memory and disk safety on an Ubuntu worker: the running managers,
 * not the files Ansible wrote. Free space below the guard floor fails because
 * what is left after the disk GC is work a person must decide about.
 */
export async function verifyResourceSafety(
  home: string,
  run: Runner,
  now = Date.now() / 1000
): Promise<Check[]> {
  return [await resourceSafety(home, run), await diskGcReported(run, now)];
}

/** What the worker's last disk GC run reclaimed, and what its worktrees,
 * package stores and tool installs hold. A worker whose GC has not run yet
 * has nothing to report; one that stopped running fails DISK_GC_RUN_STALE in
 * ubuntu:resource-safety.
 */
export async function diskGcReported(run: Runner, now: number): Promise<Check> {
  const report = await readDiskGcReport(
    run,
    policy.resourceSafety.diskGcReport
  );
  return report
    ? diskGcReportCheck('ubuntu:disk-gc', report, now)
    : {
        id: 'ubuntu:disk-gc',
        status: 'skip',
        summary: 'DISK_GC_NOT_REPORTED',
      };
}

async function resourceSafety(home: string, run: Runner): Promise<Check> {
  const probes = [
    guardsRunning,
    memoryReserved,
    agentsBounded,
    agentSliceBounded,
    swapActive,
    diskAboveFloor('/'),
    diskAboveFloor(home),
    tmpWritable,
  ];
  for (const probe of probes) {
    const failure = await probe(run);
    if (failure)
      return {
        id: 'ubuntu:resource-safety',
        status: 'fail',
        summary: failure[0],
        remedy: { action: failure[1] },
      };
  }
  return {
    id: 'ubuntu:resource-safety',
    status: 'pass',
    summary:
      'systemd-oomd, the disk guard and the disk GC timer are running, user workloads are capped below physical memory, T3 agents have per-agent limits, swap is active, free disk is above the guard floor and /tmp is writable.',
  };
}

const PROTECTION_ESCAPED = 'T3_PROTECTION_ESCAPED';
const PROTECTION_UNOBSERVED = 'T3_PROTECTION_UNOBSERVED';

/** The reserves the listener's cgroup lacks: `cpu`, `io`, `memory`. */
async function missingReserves(group: string, run: Runner): Promise<string[]> {
  const read = (file: string) =>
    run(['cat', '/sys/fs/cgroup' + group + '/' + file]);
  const [cpu, io, memory] = await Promise.all([
    read('cpu.weight'),
    read('io.weight'),
    read('memory.low'),
  ]);
  return [
    ...(cpu.ok && Number(cpu.stdout.trim()) >= 1000 ? [] : ['cpu']),
    ...(io.ok && Number(/^default (\d+)$/m.exec(io.stdout)?.[1]) >= 1000
      ? []
      : ['io']),
    ...(memory.ok &&
    Number(memory.stdout.trim()) >= policy.sizing.t3ReservedMiB * MIB
      ? []
      : ['memory']),
  ];
}

/** Whether the user manager the listener runs under hands the io controller
 * down to its units. Ubuntu delegates it cpu, memory and pids only, and
 * converge declares io for it (`Delegate=` on `user@<uid>.service`). The
 * manager's `cgroup.controllers` lists io as soon as that is loaded, but the
 * running manager enables only the controllers it found when it started:
 * what it hands down is its `cgroup.subtree_control`, which gains io on its
 * next start. Until then no unit under it has an `io.weight`, whatever its
 * drop-ins say. Undefined when the listener runs under no user manager or
 * what it hands down cannot be read. */
async function managerHandsDownIo(
  group: string,
  run: Runner
): Promise<boolean | undefined> {
  const manager = /^((?:\/[^/]+)*\/user@\d+\.service)(?:\/|$)/.exec(group)?.[1];
  if (!manager) return undefined;
  const enabled = await run([
    'cat',
    '/sys/fs/cgroup' + manager + '/cgroup.subtree_control',
  ]);
  return enabled.ok
    ? enabled.stdout.trim().split(/\s+/).includes('io')
    : undefined;
}

const PROTECTION_REMEDY = {
  unobserved:
    'No process of the worker user was found listening on the T3 port, so there is no reserve to measure: T3 is stopped or restarting. Check worker:t3-recovery and worker:t3-health, then rerun homelab check --workers.',
  manager:
    'The user manager does not hand the io controller down: converge declares it for the user manager, which takes it on its next start. Reboot the worker while it runs no agent turn (homelab converge --maintenance-reboot). Restarting T3 does not change it, and the CPU and memory reserve are already in place.',
  undeclared:
    'Run homelab converge on this worker: it declares the reserve for the unit T3 serves from and reloads the user manager, which applies it to the running T3 without a restart. If the check still fails, the listener runs outside the units converge declares; inspect its cgroup.',
};

/** The cgroup of the process listening on the T3 port; undefined when none
 * is found or it ends while it is read. */
async function listenerGroup(
  port: number,
  run: Runner
): Promise<string | undefined> {
  const listener = await run(['ss', '-Hltnp', 'sport', '=', String(port)]);
  const pid = listener.ok && /\bpid=(\d+)\b/.exec(listener.stdout)?.[1];
  if (!pid) return undefined;
  const membership = await run(['cat', `/proc/${pid}/cgroup`]);
  const group = /^0::(\/[^\n]*)$/m.exec(membership.stdout)?.[1];
  return membership.ok && group && !group.split('/').includes('..')
    ? group
    : undefined;
}

/** Measure the listener itself: Electron can leave the service's cgroup.
 * A reserve the listener lacks is named, with why it is missing where that
 * can be measured: a listener that is not there has nothing to measure, and
 * an io reserve that waits for the user manager is no fault of T3's unit: it
 * warns, and the reboot `--maintenance-reboot` gives the worker settles it.
 */
export async function t3Protection(port: number, run: Runner): Promise<Check> {
  const id = 'worker:t3-protection';
  const group = await listenerGroup(port, run);
  if (group === undefined)
    return {
      id,
      status: 'fail',
      summary: PROTECTION_UNOBSERVED,
      remedy: { action: PROTECTION_REMEDY.unobserved },
    };
  const missing = await missingReserves(group, run);
  if (!missing.length)
    return {
      id,
      status: 'pass',
      summary: 'The T3 listener has its CPU, I/O and memory reserve.',
    };
  // Only the io reserve, under a user manager that does not hand io down
  // yet: T3 kept its CPU and memory reserve and the next reboot settles the
  // rest, so it warns like the reboot that is pending rather than fails.
  const waitsForManager =
    missing.length === 1 &&
    missing[0] === 'io' &&
    (await managerHandsDownIo(group, run)) !== true;
  return {
    id,
    status: waitsForManager ? 'warn' : 'fail',
    summary: `${PROTECTION_ESCAPED} ${missing.join(' ')}`,
    remedy: {
      action: waitsForManager
        ? PROTECTION_REMEDY.manager
        : PROTECTION_REMEDY.undeclared,
    },
  };
}

/** The io reserve of the T3 listener waits for the user manager's next
 * start, which a reboot gives it: the only case `t3Protection` warns. */
export function protectionWaitsForReboot(check: Check): boolean {
  return check.id === 'worker:t3-protection' && check.status === 'warn';
}

async function oomdAgentKills(run: Runner): Promise<number | undefined> {
  const oomd = await run([
    'sudo',
    '-n',
    'journalctl',
    '--quiet',
    '--unit=systemd-oomd.service',
    '--since=24 hours ago',
    '--output=cat',
    '--grep=Killed ',
  ]);
  const oomdReadable =
    oomd.ok || (oomd.reason === 'exit' && !oomd.stderr.trim());
  const oomdKills = oomd.stdout
    .split('\n')
    .filter((line) => /Killed .*app-t3code-agents(?:[/.-])/.test(line)).length;
  return oomdReadable ? oomdKills : undefined;
}

async function kernelProviderKills(run: Runner): Promise<number | undefined> {
  const kernel = await run([
    'sudo',
    '-n',
    'journalctl',
    '--quiet',
    '--dmesg',
    '--since=24 hours ago',
    '--output=cat',
    '--grep=oom-kill:',
  ]);
  const kernelReadable =
    kernel.ok || (kernel.reason === 'exit' && !kernel.stderr.trim());
  return kernelReadable
    ? kernel.stdout
        .split('\n')
        .filter(
          (line) => /task=codex,/.test(line) && /app-t3code-agents/.test(line)
        ).length
    : undefined;
}

export async function pressureEvents(run: Runner): Promise<Check> {
  const id = 'worker:pressure-events';
  const events = await run([
    'sudo',
    '-n',
    'journalctl',
    '--quiet',
    '--unit=personal-fleet-pressure-guard.service',
    '--since=24 hours ago',
    '--output=cat',
    '--grep="event": "agent_pressure"',
  ]);
  // journalctl returns 1 when --grep found no entries. Avoid treating an
  // authorization or journal failure as evidence that no agents were stopped.
  if (!events.ok && (events.stderr.trim() || events.reason !== 'exit'))
    return {
      id,
      status: 'warn',
      summary: 'Recent pressure guard activity could not be read.',
    };
  const providerKills = await kernelProviderKills(run);
  const oomdKills = await oomdAgentKills(run);
  const { stops, dryRuns, unclassified } = pressureCounts(events.stdout);
  const count = stops.cpu + stops.io + stops.memory + stops.unknown;
  const active = await run([
    'test',
    '-e',
    '/run/personal-fleet-pressure-guard/active',
  ]);
  const warn =
    [count, unclassified, active.ok, oomdKills, providerKills].some(Boolean) ||
    [oomdKills, providerKills].includes(undefined);
  const pressure = active.ok
    ? 'The guard currently reports sustained pressure.'
    : 'The sustained-pressure marker is absent.';
  return {
    id,
    status: warn ? 'warn' : 'pass',
    summary: `In the last 24 hours the pressure guard stopped ${count} workloads (CPU: ${stops.cpu}, I/O: ${stops.io}, memory: ${stops.memory}, unknown cause: ${stops.unknown}). Dry runs: ${dryRuns}. Unclassified historical records: ${unclassified}. ${pressure} systemd-oomd agent kills: ${oomdKills ?? 'unavailable'}. Kernel shared-provider OOM kills: ${providerKills ?? 'unavailable'}.`,
    ...(warn
      ? {
          remedy: {
            action:
              'Inspect current CPU, I/O and memory stalls before changing capacity. The counts describe past interventions. For systemd-oomd kills, run homelab converge to migrate the slice policy, then inspect the systemd-oomd journal for ancestor or swap-exhaustion kills before retrying a session.',
            command:
              'cat /proc/pressure/cpu /proc/pressure/io /proc/pressure/memory',
          },
        }
      : {}),
  };
}

export async function rendererCheck(run: Runner): Promise<Check> {
  const id = 'worker:t3-renderers';
  const unit = await run([
    'systemctl',
    '--user',
    'show',
    't3code-desktop.service',
    '--property=ControlGroup',
    '--value',
  ]);
  const group = unit.stdout.trim();
  if (
    unit.ok &&
    /^\/(?:[\w@.:-]+\/)*t3code-desktop\.service$/.test(group) &&
    !group.split('/').includes('..')
  ) {
    const read = (name: string) =>
      run(['cat', '/sys/fs/cgroup' + group + '/renderers/' + name]);
    const [current, high, max] = await Promise.all([
      read('memory.current'),
      read('memory.high'),
      read('memory.max'),
    ]);
    if (
      current.ok &&
      high.ok &&
      max.ok &&
      Number(high.stdout) === policy.resourceSafety.rendererHighMiB * MIB &&
      Number(max.stdout) === policy.resourceSafety.rendererMaxMiB * MIB
    ) {
      const used = Number(current.stdout.trim());
      if (Number.isSafeInteger(used) && used >= 0)
        return used <= Number(high.stdout)
          ? {
              id,
              status: 'pass',
              summary: 'Desktop renderer memory is within its budget.',
            }
          : {
              id,
              status: 'warn',
              summary: 'T3_RENDERERS_HIGH',
              remedy: {
                action: 'Reload desktop T3 when no agent turn is running.',
              },
            };
    }
  }
  return {
    id,
    status: 'warn',
    summary: 'T3_RENDERER_LIMIT_UNVERIFIED',
    remedy: {
      action:
        'Apply converge and check the renderer subgroup after the desktop service next restarts and its recovery timer runs.',
    },
  };
}

function pressureCounts(output: string) {
  const stops = { cpu: 0, io: 0, memory: 0, unknown: 0 };
  let dryRuns = 0;
  let unclassified = 0;
  for (const line of output.trim().split('\n').filter(Boolean)) {
    try {
      const event = JSON.parse(line);
      if (event.event !== 'agent_pressure') continue;
      if (event.dry_run === true) dryRuns++;
      else if (event.dry_run === false)
        stops[
          event.reason === 'cpu'
            ? 'cpu'
            : event.reason === 'io'
              ? 'io'
              : event.reason === 'memory'
                ? 'memory'
                : 'unknown'
        ]++;
      else unclassified++;
    } catch {
      unclassified++;
    }
  }
  return { stops, dryRuns, unclassified };
}
