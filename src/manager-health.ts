import { statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import macos from '../ansible/macos/policy.json';
import { launcherCheck } from './workstation-checks';
import { diskGcReportCheck, readDiskGcReport } from './disk-gc-report';
import type { Check, Runner } from './types';

/** Read-only measurements of the manager's operating system and disk, from
 * the floors `ansible/macos/policy.json` declares. Nothing a command printed
 * is reported: only what was concluded from it.
 */
export async function managerHealth(
  run: Runner,
  home = homedir(),
  { uid, user }: { uid: number; user: string } = {
    uid: userInfo().uid,
    user: userInfo().username,
  }
): Promise<Check[]> {
  return [
    await launcherCheck(run, home),
    await managerRelease(run),
    await managerUpdates(run),
    await managerDisk(run),
    await containerWatchdog(run, home),
    await managerClock(run),
    await managerWatch(run, uid),
    await managerDiskGc(run, uid, home),
    await managerWorktreeReaper(run, uid),
    await managerBuildPressure(run, uid, home),
    await managerJobLogs(run, home, user, uid),
    managerResourceCoverage(),
    await managerLegacyAgents(run, home, uid),
  ];
}

/** The one grant every administrator step of the manager is given with. */
const GRANT =
  'ansible-playbook -e user=$(id -un) -K ansible/macos/manager-privilege.yml';

/** The manager keeps network time: every worker's clock is measured against
 * it. Reading the setting needs root, through the grant manager-privilege.yml
 * installs; manager.yml asserts the same reading.
 */
export async function managerClock(run: Runner): Promise<Check> {
  const result = await run(
    ['sudo', '-n', '/usr/sbin/systemsetup', '-getusingnetworktime'],
    { timeoutMs: 10_000 }
  );
  const on = /Network Time:\s*On\b/i.test(result.stdout);
  const off = /Network Time:\s*Off\b/i.test(result.stdout);
  if (!result.ok || (!on && !off))
    return {
      id: 'manager:clock',
      status: 'warn',
      summary: 'MANAGER_CLOCK_UNOBSERVED',
      remedy: {
        action: `Reading whether network time is on needs the manager's grant. Give it once, as an administrator, from the homelab checkout converge runs: ${GRANT}`,
      },
    };
  if (on)
    return {
      id: 'manager:clock',
      status: 'pass',
      summary: 'The manager keeps its clock on network time.',
    };
  return {
    id: 'manager:clock',
    status: 'fail',
    summary: 'MANAGER_CLOCK_NOT_SYNCHRONISED',
    remedy: {
      action:
        'Turn on Set time and date automatically in System Settings > General > Date & Time (sudo systemsetup -setusingnetworktime on). Every worker clock is measured against the manager.',
    },
  };
}

/** notify runs on a schedule as the launchd job manager.yml installs:
 * without it no heartbeat is stored and no notification is sent.
 */
export async function managerWatch(run: Runner, uid: number): Promise<Check> {
  const label = macos.fleetWatch.label;
  const result = await run(['/bin/launchctl', 'print', `gui/${uid}/${label}`], {
    timeoutMs: 10_000,
  });
  if (!result.ok)
    return {
      id: 'manager:watch',
      status: 'fail',
      summary: 'MANAGER_WATCH_NOT_LOADED',
      remedy: {
        action: `Run homelab converge on the manager: it installs and loads ${label} with ansible/macos/manager.yml. Until then no heartbeat reaches the bucket, and the heartbeat workflow fails.`,
      },
    };
  // launchd keeps how the last run ended; a job that never ran has none.
  const exit = /last exit code = (\d+)/.exec(result.stdout)?.[1];
  if (exit !== undefined && exit !== '0')
    return {
      id: 'manager:watch',
      status: 'warn',
      summary: `MANAGER_WATCH_FAILING exit ${exit}`,
      remedy: {
        action: `Its last run failed. Read ~/${macos.jobLogs.directory}/${label}.err.log, and run homelab notify on the manager to see the same failure.`,
      },
    };
  return {
    id: 'manager:watch',
    status: 'pass',
    summary: `notify runs on a schedule (${label}).`,
  };
}

/** Cleanup is declared in Ansible; this only measures its launchd job. */
export async function managerWorktreeReaper(
  run: Runner,
  uid: number
): Promise<Check> {
  const id = 'manager:worktree-reaper';
  const label = macos.worktreeReaper.label;
  const result = await run(['/bin/launchctl', 'print', `gui/${uid}/${label}`], {
    timeoutMs: 10_000,
  });
  if (!result.ok)
    return {
      id,
      status: 'fail',
      summary: 'MANAGER_WORKTREE_REAPER_NOT_LOADED',
      remedy: {
        action: `Run homelab converge on the manager to install and load ${label}.`,
      },
    };
  const exit = /last exit code = (-?\d+)/.exec(result.stdout)?.[1];
  if (exit !== undefined && exit !== '0')
    return {
      id,
      status: 'warn',
      summary: `MANAGER_WORKTREE_REAPER_FAILING exit ${exit}`,
      remedy: {
        action: `Read ~/${macos.jobLogs.directory}/${label}.err.log and ${label}.out.log, then run homelab converge on the manager. Unreadable thread evidence prevents cleanup.`,
      },
    };
  return {
    id,
    status: 'pass',
    summary: `Settled worktree orphan cleanup runs on a schedule (${label}).`,
  };
}

/** What the build pressure job reported on its last pass. */
interface PressureReport {
  time: number;
  matched: number;
  adjusted: number;
  failed: number;
  controls: Record<string, string>;
}

function pressureReport(text: string): PressureReport | undefined {
  try {
    const value = JSON.parse(text) as Partial<PressureReport>;
    return typeof value.time === 'number' &&
      typeof value.matched === 'number' &&
      typeof value.adjusted === 'number' &&
      typeof value.failed === 'number' &&
      typeof value.controls === 'object' &&
      value.controls !== null
      ? (value as PressureReport)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Builds are kept from starving the desktop by controls declared in
 * `buildPressure` (ansible/macos/policy.json) and installed by manager.yml:
 * Xcode's bound on concurrent compile tasks, and a job that puts the
 * simulator runtime's helpers and Xcode's build services into background
 * scheduling. This measures the effective settings: the job is loaded and
 * has run lately, the system supports the controls it uses, and Xcode holds
 * the declared bound. A local override of the bound shows here.
 */
export async function managerBuildPressure(
  run: Runner,
  uid: number,
  home: string,
  now = Date.now() / 1000
): Promise<Check> {
  const id = 'manager:build-pressure';
  const policy = macos.buildPressure;
  const label = policy.label;
  const loaded = await run(['/bin/launchctl', 'print', `gui/${uid}/${label}`], {
    timeoutMs: 10_000,
  });
  if (!loaded.ok)
    return {
      id,
      status: 'fail',
      summary: 'MANAGER_BUILD_PRESSURE_NOT_LOADED',
      remedy: {
        action: `Run homelab converge on the manager: it installs and loads ${label} with ansible/macos/manager.yml. Until then simulator builds and their helpers run at foreground priority.`,
      },
    };
  const log = `~/${macos.jobLogs.directory}/${label}.err.log`;
  const exit = /last exit code = (-?\d+)/.exec(loaded.stdout)?.[1];
  if (exit !== undefined && exit !== '0')
    return {
      id,
      status: 'warn',
      summary: `MANAGER_BUILD_PRESSURE_FAILING exit ${exit}`,
      remedy: {
        action: `Its last pass failed. Read ${log}, then run homelab converge on the manager.`,
      },
    };
  const bound = policy.xcodeCompileTasks;
  const [cores, held, saved] = await Promise.all([
    run(['/usr/sbin/sysctl', '-n', 'hw.ncpu'], { timeoutMs: 10_000 }),
    run(['/usr/bin/defaults', 'read', bound.domain, bound.key], {
      timeoutMs: 10_000,
    }),
    run(['cat', `${home}/${policy.report}`], { timeoutMs: 10_000 }),
  ]);
  const declared = Math.max(
    Number(cores.stdout.trim()) - bound.reservedCores,
    bound.minimum
  );
  if (!cores.ok || !Number.isFinite(declared))
    return {
      id,
      status: 'warn',
      summary: 'MANAGER_BUILD_PRESSURE_UNMEASURED',
      remedy: { action: 'The core count could not be read; rerun check.' },
    };
  if (!held.ok || held.stdout.trim() !== String(declared))
    return {
      id,
      status: 'fail',
      summary: `MANAGER_BUILD_CONCURRENCY_OVERRIDDEN expected ${declared} observed ${held.ok ? held.stdout.trim().slice(0, 12) : 'unset'}`,
      remedy: {
        action: `Xcode does not hold the declared bound on concurrent compile tasks (${bound.key}): a person set another value, or the preference was cleared. Remove the local setting (defaults delete ${bound.domain} ${bound.key}) and run homelab converge. New builds take the bound; running builds are not interrupted.`,
      },
    };
  return pressureOutcome(saved.ok ? pressureReport(saved.stdout) : undefined, {
    declared,
    label,
    log,
    now,
  });
}

/** What the last pass reported, against the bound the manager holds. */
function pressureOutcome(
  report: PressureReport | undefined,
  {
    declared,
    label,
    log,
    now,
  }: {
    declared: number;
    label: string;
    log: string;
    now: number;
  }
): Check {
  const id = 'manager:build-pressure';
  const policy = macos.buildPressure;
  if (!report)
    return {
      id,
      status: 'pass',
      summary: `Builds use at most ${declared} compile tasks; the job runs on a schedule (${label}) and has not reported a pass yet.`,
    };
  if (now - report.time > policy.staleSeconds)
    return {
      id,
      status: 'warn',
      summary: 'MANAGER_BUILD_PRESSURE_STALE',
      remedy: {
        action: `The job is loaded but has not reported a pass in ${policy.staleSeconds} seconds: launchd does not run it while the manager sleeps, or it cannot write ${policy.report}. Read ${log} and check manager:power.`,
      },
    };
  const unsupported = Object.entries(report.controls)
    .filter(([, state]) => state !== 'ok')
    .map(
      ([control, state]) =>
        `${control.replace(/[^a-z]/g, '')} ${String(state).replace(/[^a-z]/g, '')}`
    );
  if (unsupported.length)
    return {
      id,
      status: 'warn',
      summary: `MANAGER_BUILD_PRESSURE_UNSUPPORTED ${unsupported.join(', ')}`,
      remedy: {
        action: `This macOS does not accept a control the job uses, so the helpers it matches are only partly lowered. Compile tasks are still bounded at ${declared}. Update macOS, or report it as a homelab issue with the control named here.`,
      },
    };
  return {
    id,
    status: 'pass',
    summary: `Builds use at most ${declared} compile tasks; simulator helpers and build services run in the background (${label}, last pass matched ${report.matched}, adjusted ${report.adjusted}).`,
  };
}

/** A report older than this says the job stopped running: it runs at least
 * hourly. */
const DISK_GC_STALE_SECONDS = 3 * 3600;

/** The manager's disk GC runs on a schedule as the launchd job manager.yml
 * installs, like a worker's timer: without it worktrees, tool installs and
 * homelab checkouts grow until the disk is full. Its report says what the
 * last run reclaimed and what the worktrees and package stores hold.
 */
export async function managerDiskGc(
  run: Runner,
  uid: number,
  home: string,
  now = Date.now() / 1000
): Promise<Check> {
  const id = 'manager:disk-gc';
  const label = macos.diskGc.label;
  const result = await run(['/bin/launchctl', 'print', `gui/${uid}/${label}`], {
    timeoutMs: 10_000,
  });
  if (!result.ok)
    return {
      id,
      status: 'fail',
      summary: 'MANAGER_DISK_GC_NOT_LOADED',
      remedy: {
        action: `Run homelab converge on the manager: it installs and loads ${label} with ansible/macos/manager.yml. Until then nothing removes idle worktrees, unused tool versions or old homelab checkouts on the manager.`,
      },
    };
  const log = `~/${macos.jobLogs.directory}/${label}.err.log`;
  const exit = /last exit code = (\d+)/.exec(result.stdout)?.[1];
  if (exit !== undefined && exit !== '0')
    return {
      id,
      status: 'warn',
      summary: `MANAGER_DISK_GC_FAILING exit ${exit}`,
      remedy: {
        action: `Its last run failed. Read ${log}, and run it once by hand with launchctl kickstart gui/$(id -u)/${label} to see the same failure.`,
      },
    };
  const report = await readDiskGcReport(run, `${home}/${macos.diskGc.report}`);
  if (!report)
    return {
      id,
      status: 'pass',
      summary: `The disk GC runs on a schedule (${label}); it has not reported a run yet.`,
    };
  if (now - report.finished > DISK_GC_STALE_SECONDS)
    return {
      id,
      status: 'warn',
      summary: `MANAGER_DISK_GC_STALE last run ${Math.round((now - report.finished) / 3600)} hours ago`,
      remedy: {
        action: `The job is loaded but has not finished a run for hours: launchd does not start it while the manager sleeps, or a run hangs. Read ${log}, and check that the manager never sleeps on AC power (manager:power).`,
      },
    };
  return diskGcReportCheck(id, report, now);
}

/** The logs of the manager's scheduled jobs, the size newsyslog keeps them
 * under, and the drop-in manager-privilege.yml installs for it.
 */
export function jobLogs(home: string): string[] {
  return [macos.fleetSync.label, macos.fleetWatch.label].flatMap((label) =>
    ['out', 'err'].map((stream) =>
      join(home, macos.jobLogs.directory, `${label}.${stream}.log`)
    )
  );
}

export const newsyslogDropIn = (user: string): string =>
  `/etc/newsyslog.d/homelab-${user}.conf`;

function rotationLoaded(text: string, config: string): boolean {
  return (
    text.includes('/usr/sbin/newsyslog') &&
    text.includes(config) &&
    !/last exit code = [1-9]/.test(text)
  );
}

/** The logs of the scheduled jobs stay under a fixed size: the newsyslog
 * drop-in that rotates them is in place, names each of them, and none has
 * grown past twice the size it is rotated at (newsyslog runs hourly).
 */
export async function managerJobLogs(
  run: Runner,
  home: string,
  user: string,
  uid = userInfo().uid
): Promise<Check> {
  const logs = jobLogs(home);
  const dropIn = await run(['cat', newsyslogDropIn(user)]);
  const declared =
    dropIn.ok &&
    dropIn.stdout.includes('# Managed by homelab: manager job logs') &&
    logs.every((log) => dropIn.stdout.includes(`${log} `));
  let userRotation = false;
  if (!declared) {
    const config = await run([
      'cat',
      join(home, macos.jobLogs.directory, 'newsyslog.conf'),
    ]);
    const loaded = await run([
      '/bin/launchctl',
      'print',
      `gui/${uid}/${macos.jobLogs.label}`,
    ]);
    userRotation =
      config.ok &&
      loaded.ok &&
      rotationLoaded(
        loaded.stdout,
        join(home, macos.jobLogs.directory, 'newsyslog.conf')
      ) &&
      config.stdout.includes('# Managed by homelab: manager job logs') &&
      logs.every((log) =>
        config.stdout.includes(
          `${log} 600 ${macos.jobLogs.keep} ${macos.jobLogs.maxKiB} * NZ`
        )
      );
  }
  if (!declared && !userRotation)
    return {
      id: 'manager:job-logs',
      status: 'warn',
      summary: 'MANAGER_JOB_LOG_ROTATION_MISSING',
      remedy: {
        action: `Run converge to install and load the manager's user-owned newsyslog rotation job. The administrator rotation remains supported through ansible/macos/manager-privilege.yml.`,
      },
    };
  const limit = 2 * macos.jobLogs.maxKiB * 1024;
  const large = logs.filter((log) => {
    try {
      return statSync(log).size > limit;
    } catch {
      return false;
    }
  });
  if (large.length)
    return {
      id: 'manager:job-logs',
      status: 'warn',
      summary: `MANAGER_JOB_LOG_OVERSIZED ${large.length} logs`,
      remedy: {
        action: `newsyslog rotates these logs once they pass ${macos.jobLogs.maxKiB} KiB but has not: check that it runs (sudo newsyslog -nv -f ${newsyslogDropIn(user)}) and read /var/log/system.log for its errors.`,
      },
    };
  return {
    id: 'manager:job-logs',
    status: 'pass',
    summary: `newsyslog keeps the scheduled jobs' logs under ${macos.jobLogs.maxKiB} KiB.`,
  };
}

/** The manager runs at least the macOS release the policy names. */
export async function managerRelease(run: Runner): Promise<Check> {
  const id = 'manager:release';
  const result = await run(['sw_vers', '-productVersion']);
  const major = /^(\d+)(?:\.\d+)*$/.exec(result.stdout.trim())?.[1];
  if (!result.ok || major === undefined)
    return { id, status: 'skip', summary: 'MANAGER_RELEASE_UNOBSERVED' };
  if (Number(major) >= macos.minimumMajorVersion)
    return {
      id,
      status: 'pass',
      summary: `The manager runs macOS ${major}, at least the required ${macos.minimumMajorVersion}.`,
    };
  return {
    id,
    status: 'fail',
    summary: `MANAGER_RELEASE_UNSUPPORTED macOS ${major}, below ${macos.minimumMajorVersion}`,
    remedy: {
      action: `Update the manager to macOS ${macos.minimumMajorVersion} or later in System Settings > General > Software Update, then rerun converge.`,
    },
  };
}

/** Pending macOS updates warn, and so does one that waits for a restart.
 * `--no-scan` reads the list macOS already has: nothing is downloaded.
 */
export async function managerUpdates(run: Runner): Promise<Check> {
  const id = 'manager:updates';
  const result = await run(['softwareupdate', '--list', '--no-scan'], {
    timeoutMs: 60_000,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  if (!result.ok)
    return { id, status: 'skip', summary: 'MANAGER_UPDATES_UNOBSERVED' };
  const pending = (output.match(/^\s*\* Label:/gm) ?? []).length;
  const restart = /Action:\s*restart/i.test(output);
  if (pending === 0)
    return { id, status: 'pass', summary: 'No macOS update is pending.' };
  return {
    id,
    status: 'warn',
    summary: restart
      ? `MANAGER_RESTART_PENDING ${pending} updates, at least one waits for a restart`
      : `MANAGER_UPDATES_PENDING ${pending} updates`,
    remedy: {
      action:
        'Install the pending updates in System Settings > General > Software Update at a time no worker depends on the manager, then rerun converge.',
    },
  };
}

const MIB = 1024;
const GIB = 1024 ** 3;

/** Free space on the data volume, and the space Docker Desktop holds. */
export async function managerDisk(run: Runner): Promise<Check> {
  const id = 'manager:disk';
  const df = await run(['df', '-Pk', '/System/Volumes/Data']);
  const kib = Number(df.stdout.split('\n')[1]?.trim().split(/\s+/)[3]);
  if (!df.ok || !Number.isFinite(kib))
    return { id, status: 'skip', summary: 'MANAGER_DISK_UNOBSERVED' };
  const free = Math.floor(kib / MIB);
  const docker = await dockerBytes(run);
  const dockerGiB = docker === null ? null : docker / GIB;
  const held =
    dockerGiB === null ? '' : `; Docker holds ${dockerGiB.toFixed(1)} GiB`;
  const remedy = {
    action:
      'Free space on the manager: docker system prune removes unused images and build cache; empty large caches and downloads.',
  };
  if (free < macos.disk.failFreeMiB)
    return {
      id,
      status: 'fail',
      summary: `MANAGER_DISK_FULL ${free} MiB free${held}`,
      remedy,
    };
  if (free < macos.disk.warnFreeMiB)
    return {
      id,
      status: 'warn',
      summary: `MANAGER_DISK_LOW ${free} MiB free${held}`,
      remedy,
    };
  if (dockerGiB !== null && dockerGiB > macos.disk.dockerWarnGiB)
    return {
      id,
      status: 'warn',
      summary: `MANAGER_DOCKER_DISK_LARGE ${free} MiB free${held}`,
      remedy,
    };
  return {
    id,
    status: 'pass',
    summary: `${Math.floor(free / MIB)} GiB free on the data volume${held}.`,
  };
}

const UNITS: Record<string, number> = {
  B: 1,
  kB: 1e3,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
};

/** The bytes of images, containers, volumes and build cache, or null when
 * Docker does not answer.
 */
async function dockerBytes(run: Runner): Promise<number | null> {
  const result = await run(
    ['docker', 'system', 'df', '--format', '{{.Size}}'],
    { timeoutMs: 30_000 }
  );
  if (!result.ok) return null;
  let total = 0;
  for (const line of result.stdout.split('\n')) {
    const match = /^([\d.]+)\s*([kKMGT]?B)$/.exec(line.trim());
    if (match) total += Number(match[1]) * (UNITS[match[2]!] ?? 0);
  }
  return total;
}

/** What the container watchdog remembers (ansible/monitoring/container-watchdog.py). */
type WatchdogMemory = Record<
  string,
  { restarts?: number[]; capped?: number | null }
>;

/** A container the watchdog stopped restarting is a restart storm: it fails,
 * and one it restarted within the hour warns.
 */
export async function containerWatchdog(
  run: Runner,
  home: string,
  now = Date.now()
): Promise<Check> {
  const id = 'manager:container-watchdog';
  const result = await run([
    'cat',
    join(home, 'Library/Caches/homelab/container-watchdog.json'),
  ]);
  let memory: WatchdogMemory;
  try {
    memory = JSON.parse(result.stdout) as WatchdogMemory;
  } catch {
    memory = {};
  }
  if (!result.ok || typeof memory !== 'object' || memory === null)
    return { id, status: 'skip', summary: 'CONTAINER_WATCHDOG_UNOBSERVED' };
  const hour = (time: unknown) =>
    typeof time === 'number' && now / 1000 - time < 3600;
  const names = Object.keys(memory).filter((name) =>
    /^[A-Za-z0-9_.-]{1,128}$/.test(name)
  );
  const capped = names.filter((name) => hour(memory[name]?.capped));
  const restarted = names.filter((name) =>
    (memory[name]?.restarts ?? []).some(hour)
  );
  const remedy = {
    action:
      'Read the container watchdog log (~/Library/Application Support/homelab/container-watchdog/watchdog.log) and the container logs, fix the cause, then docker restart the container.',
  };
  if (capped.length)
    return {
      id,
      status: 'fail',
      summary: `CONTAINER_RESTART_STORM ${capped.join(' ')}`,
      remedy,
    };
  if (restarted.length)
    return {
      id,
      status: 'warn',
      summary: `CONTAINER_RESTARTED_UNHEALTHY ${restarted.join(' ')}`,
      remedy,
    };
  return {
    id,
    status: 'pass',
    summary: 'No container stayed unhealthy in the last hour.',
  };
}

/** macOS has no Linux cgroup admission or writer guard. Report that boundary
 * explicitly rather than treating the scheduled collector as a reserve. */
export function managerResourceCoverage(): Check {
  const missing = Object.entries(macos.resourceCoverage)
    .filter(([, supported]) => !supported)
    .map(([name]) => name);
  return {
    id: 'manager:resource-coverage',
    status: missing.length ? 'warn' : 'pass',
    summary: missing.length
      ? `MANAGER_RESOURCE_GUARD_UNSUPPORTED ${missing.join(', ')}`
      : 'Manager resource guards are supported.',
    remedy: {
      action:
        'macOS manager jobs use background CPU and I/O priority and scheduled disk collection, but these do not enforce admission or a disk reserve. Keep capacity available, monitor manager:disk and manager:disk-gc, and place agent work on Ubuntu workers with measured resource guards.',
    },
  };
}

export async function managerLegacyAgents(
  run: Runner,
  home: string,
  uid: number
): Promise<Check> {
  const remaining: string[] = [];
  for (const { legacy: label } of macos.legacyAgents) {
    const installed = await run([
      'test',
      '-e',
      join(home, 'Library/LaunchAgents', `${label}.plist`),
    ]);
    const loaded = await run([
      '/bin/launchctl',
      'print',
      `gui/${uid}/${label}`,
    ]);
    if (installed.ok || loaded.ok) remaining.push(label);
  }
  return remaining.length
    ? {
        id: 'manager:legacy-agents',
        status: 'warn',
        summary: `MANAGER_LEGACY_AGENTS_REMAIN ${remaining.join(', ')}`,
        remedy: {
          action:
            'Run converge to retire replaced LaunchAgents. For monitoring only, preview with homelab converge --only legacy-monitoring --dry-run, then omit --dry-run; the replacement must remain running.',
        },
      }
    : {
        id: 'manager:legacy-agents',
        status: 'pass',
        summary: 'No replaced legacy LaunchAgents remain.',
      };
}
