import { powerRecoveryCheck } from './power-recovery';
import { unattendedRecoveryCheck } from './unattended-recovery';
import { wifiPowerSaveCheck } from './wifi-powersave';
import { workerEgressCheck } from './worker-egress';
import { auditUbuntu } from './platform/ubuntu-audit';
import { verifyUbuntuBoot } from './platform/ubuntu-verify';
import { wipGuardCheck } from './platform/wip-guard-check';
import { verifyResourceSafety } from './platform/resource-verify';
import policy from '../ansible/ubuntu/policy.json';
import { userInfo } from 'node:os';
import {
  T3_HEALTH_SCRIPT,
  deadlineRestartsCheck,
  hangEvidence,
  t3StabilityCheck,
  runningVersionCheck,
  t3Unit,
} from './platform/t3-service';
import {
  DEFAULT_FEATURES,
  featuresCheck,
  notApplicable,
  offReason,
  partsOff,
  presentParts,
  type WorkerFeatures,
} from './worker-features';
import { detectMachineClass, type MachineClass } from './machine/machine-class';
import { compareDebianVersions } from './platform/debian-version';
import { packagePins, ubuntuRelease } from './platform/ubuntu-release';
import type { Check, Runner } from './types';

function check(id: string, ok: boolean, summary: string): Check {
  return {
    id,
    status: ok ? 'pass' : 'fail',
    summary,
    ...(!ok
      ? {
          remedy: {
            action:
              'Apply the approved converge revision over verified SSH, then rerun check --workers. No password prompt or state reset is attempted by health.',
          },
        }
      : {}),
  };
}
/** A pin is a minimum (docs/worker-contract.md): Ubuntu's security updates
 * may move a package past it, which is reported but never undone. */
export function pinnedPackage(
  name: string,
  pinned: string,
  installed: string | undefined
): Check {
  const order =
    installed === undefined ? -1 : compareDebianVersions(installed, pinned);
  if (order < 0 && name === 'tailscale' && installed !== undefined)
    return {
      id: `worker:package:${name}`,
      status: 'fail',
      summary: `PACKAGE_BELOW_PIN ${name} ${installed}, pinned ${pinned}`,
      remedy: {
        action:
          'A converge never upgrades an active VPN. Run homelab converge --maintenance-reboot: it upgrades Tailscale to the pin in a detached unit on the worker and waits for the worker to answer again.',
      },
    };
  if (order <= 0)
    return check(
      `worker:package:${name}`,
      order === 0,
      order === 0
        ? 'Installed at the version the policy pins.'
        : `PACKAGE_BELOW_PIN ${name} ${installed ?? 'missing'}, pinned ${pinned}`
    );
  return {
    id: `worker:package:${name}`,
    status: 'warn',
    summary: `PACKAGE_NEWER_THAN_PIN ${name} ${installed}, pinned ${pinned}`,
    remedy: {
      action:
        'An unattended security update moved this package past its pin, and it is kept. Raise the pin in the Ubuntu policy when the snapshot moves.',
    },
  };
}

/** Observed unit state for a failed service check, e.g.
 * `SERVICE_NOT_INSTALLED beszel-agent.service (inactive)`. */
export function serviceState(name: string, show: string): string {
  const field = (key: string) =>
    new RegExp(`^${key}=(.*)$`, 'm').exec(show)?.[1] ?? '';
  const file = field('UnitFileState');
  const state = field('ActiveState') || 'unknown';
  const code = !file
    ? 'SERVICE_NOT_INSTALLED'
    : state !== 'active'
      ? 'SERVICE_NOT_RUNNING'
      : file !== 'enabled'
        ? 'SERVICE_NOT_ENABLED'
        : 'SERVICE_RESTART_POLICY';
  return `${code} ${name}.service (${state}, unit file ${file || 'missing'}, restart ${field('Restart') || 'unknown'})`;
}

/** Measured runtime evidence, independent of installer receipts. What a
 * worker's declared features leave out, and what its class of machine does
 * not have, is reported as not applicable, with the reason. */
export async function workerHostChecks(
  user: string,
  run: Runner,
  features: WorkerFeatures = DEFAULT_FEATURES,
  powerRecoveryNote?: string
): Promise<Check[]> {
  const audit = await auditUbuntu(run);
  const off = partsOff(features);
  const { machine, virtualization } = await detectMachineClass(run);
  const checks = [
    check(
      'worker:ubuntu',
      audit.supported,
      'Required Ubuntu release and architecture.'
    ),
    check(
      'worker:sudo',
      audit.passwordlessSudo,
      'Designated worker user has noninteractive sudo.'
    ),
    ...Object.entries(packagePins(ubuntuRelease(audit.release))).map(
      ([name, version]) =>
        off.packages.includes(name)
          ? notApplicable(`worker:package:${name}`, offReason(features, name))
          : pinnedPackage(name, version, audit.packages[name])
    ),
    pinnedPackage(
      'tailscale',
      policy.tailscale.version,
      audit.packages['tailscale']
    ),
  ];
  for (const name of policy.alwaysOnServices) {
    if (off.services.includes(name)) {
      checks.push(
        notApplicable(`worker:service:${name}`, offReason(features, name))
      );
      continue;
    }
    const unit = await run([
      'systemctl',
      'show',
      `${name}.service`,
      '--property=UnitFileState,ActiveState,Restart',
    ]);
    const active =
      name === 'beszel-agent'
        ? /^ActiveState=active$/m.test(unit.stdout)
        : audit.services[name] === true;
    const ok =
      unit.ok &&
      active &&
      /^UnitFileState=enabled$/m.test(unit.stdout) &&
      /^Restart=always$/m.test(unit.stdout);
    checks.push(
      check(
        `worker:service:${name}`,
        ok,
        ok
          ? 'Required system service is active, enabled for boot and restarts unconditionally.'
          : serviceState(name, unit.stdout)
      )
    );
  }
  checks.push(await rebootPendingCheck(audit.rebootPending, run));
  checks.push(await updatesPendingCheck(run));
  checks.push(featuresCheck(features, await presentParts(run, user, features)));
  checks.push(
    ...(await recoveryChecks(run, features, {
      machine,
      virtualization,
      ...(powerRecoveryNote ? { note: powerRecoveryNote } : {}),
    }))
  );
  checks.push(...(await verifyUbuntuBoot(user, run, machine)));
  checks.push(...(await verifyResourceSafety(userInfo().homedir, run)));
  return checks;
}

async function recoveryChecks(
  run: Runner,
  features: WorkerFeatures,
  host: { machine: MachineClass; virtualization: string; note?: string }
): Promise<Check[]> {
  const checks: Check[] = [];
  const t3 = await run([
    'systemctl',
    '--user',
    'show',
    t3Unit(features.session),
    '--property=ActiveState,UnitFileState,Restart',
  ]);
  checks.push(
    check(
      'worker:t3-recovery',
      t3.ok &&
        /^ActiveState=active$/m.test(t3.stdout) &&
        /^UnitFileState=enabled$/m.test(t3.stdout) &&
        /^Restart=(always|on-failure)$/m.test(t3.stdout),
      features.session === 'headless'
        ? 'The T3 server runs as an enabled lingering user service with automatic crash recovery.'
        : 'The T3 desktop app runs as an enabled session service with automatic crash recovery.'
    )
  );
  checks.push(await t3HealthCheck(run));
  checks.push(await wipGuardCheck(run));
  checks.push(await t3StabilityCheck(run, userInfo().homedir));
  checks.push(
    await runningVersionCheck(run, userInfo().uid, Date.now(), features.session)
  );
  checks.push(await deadlineRestartsCheck(run));
  const renewal = await run([
    'systemctl',
    '--user',
    'is-active',
    'personal-worker-auth.timer',
  ]);
  checks.push(
    check(
      'worker:credential-renewal',
      renewal.ok,
      'Worker credential renewal timer is active.'
    )
  );
  checks.push(await serviceRecoveryCheck(run));
  checks.push(
    host.machine === 'virtual'
      ? notApplicable(
          'worker:power-loss-recovery',
          `a virtual machine (${host.virtualization}) has no firmware its guest can read, and its provider restarts it after a power loss${host.note ? ` (${host.note})` : ''}`
        )
      : await powerRecoveryCheck(run)
  );
  checks.push(await wifiPowerSaveCheck(run));
  checks.push(await workerEgressCheck(run));
  checks.push(await unattendedRecoveryCheck(run));
  return checks;
}

/** The recovery timer is active, the script its unit runs exists, and the
 * last run of the unit succeeded: a watchdog that fails on every tick is not
 * recovery. */
export async function serviceRecoveryCheck(run: Runner): Promise<Check> {
  const timer = await run([
    'systemctl',
    '--user',
    'is-active',
    'personal-worker-recovery.timer',
  ]);
  const script = await run(['test', '-r', T3_HEALTH_SCRIPT]);
  const unit = await run([
    'systemctl',
    '--user',
    'show',
    'personal-worker-recovery.service',
    '--property=Result',
  ]);
  const result = /^Result=(.*)$/m.exec(unit.stdout)?.[1] ?? 'unknown';
  const summary = !timer.ok
    ? 'WORKER_RECOVERY_TIMER_INACTIVE'
    : !script.ok
      ? 'WORKER_RECOVERY_SCRIPT_MISSING'
      : !unit.ok || result !== 'success'
        ? `WORKER_RECOVERY_LAST_RUN_FAILED (${/^[\w-]+$/.test(result) ? result : 'unknown'})`
        : 'Worker service recovery timer is active and its last run succeeded.';
  return check(
    'worker:service-recovery',
    timer.ok && script.ok && unit.ok && result === 'success',
    summary
  );
}

/** The retained first successful loopback probe, measured from this boot. */
async function bootToServingSeconds(run: Runner): Promise<number | null> {
  const marker = await run([
    'cat',
    `/run/user/${userInfo().uid}/personal-t3-boot-readiness-ms`,
  ]);
  const value = marker.stdout.trim();
  const milliseconds = Number(value);
  return marker.ok && /^\d+$/.test(value) && Number.isSafeInteger(milliseconds)
    ? milliseconds / 1000
    : null;
}

/** Check the current server independently of the boot readiness record. */
export async function t3HealthCheck(run: Runner): Promise<Check> {
  const probe = await run(
    [
      'curl',
      '--fail',
      '--silent',
      '--max-time',
      '10',
      'http://127.0.0.1:3773/.well-known/t3/environment',
    ],
    { timeoutMs: 15_000 }
  );
  const answers = probe.ok && hasEnvironmentIdentity(probe.stdout);
  const boot = answers ? await bootServing(run) : { late: false, summary: '' };
  const ok = answers && !boot.late;
  return {
    id: 'worker:t3-health',
    status: ok ? 'pass' : 'fail',
    summary: boot.late
      ? boot.summary
      : `${answers ? 'T3 local API answers with its environment identity within 10 seconds.' : 'T3 local API did not answer with its environment identity within 10 seconds.'}${boot.summary}${await hangEvidence(run, userInfo().homedir)}`,
    ...(!ok
      ? {
          remedy: {
            action: boot.late
              ? 'The first successful T3 loopback probe was later than t3Service.bootServingSeconds in ansible/ubuntu/policy.json. Read the journal of the T3 unit and of personal-worker-recovery for what delayed the start after boot.'
              : 'Apply the approved converge revision over verified SSH, then rerun check --workers. No password prompt or state reset is attempted by health.',
          },
        }
      : {}),
  };
}

function hasEnvironmentIdentity(response: string): boolean {
  try {
    const value: unknown = JSON.parse(response);
    return (
      typeof value === 'object' &&
      value !== null &&
      typeof (value as Record<string, unknown>)['environmentId'] === 'string'
    );
  } catch {
    return false;
  }
}

/** Compare the first successful loopback probe with the boot-serving deadline. */
async function bootServing(
  run: Runner
): Promise<{ late: boolean; summary: string }> {
  const limit = policy.t3Service.bootServingSeconds;
  const serving = await bootToServingSeconds(run);
  if (serving === null)
    return { late: false, summary: ' Boot readiness was not measured.' };
  if (serving > limit)
    return {
      late: true,
      summary: `T3_BOOT_SERVING_LATE: The first successful T3 loopback probe was ${serving} seconds after boot, past the ${limit} seconds a worker is given to serve after a power loss.`,
    };
  return {
    late: false,
    summary: ` The first successful T3 loopback probe was ${serving} seconds after boot (at most ${limit}).`,
  };
}

const DAY_SECONDS = 86_400;

/** Kernel and library updates apply only after a reboot. A pending reboot
 * warns with its age, and fails once it is older than `policy.json` allows.
 */
export async function rebootPendingCheck(
  pending: boolean,
  run: Runner,
  now = Date.now()
): Promise<Check> {
  const id = 'worker:reboot-pending';
  if (!pending) return { id, status: 'pass', summary: 'No reboot is pending.' };
  const since = await run(['stat', '-c', '%Y', '/var/run/reboot-required']);
  const seconds = Number(since.stdout.trim());
  const days =
    since.ok && /^\d+$/.test(since.stdout.trim())
      ? Math.max(0, Math.floor((now / 1000 - seconds) / DAY_SECONDS))
      : null;
  const age = days === null ? '' : ` for ${days} days`;
  return {
    id,
    status:
      days !== null && days > policy.rebootPendingFailDays ? 'fail' : 'warn',
    summary: `REBOOT_PENDING${age}: installed updates apply only after a reboot.`,
    remedy: {
      action:
        'Reboot the worker when no agent turn is running (sudo systemctl reboot on the worker), then confirm it returns to ready with homelab check --workers.',
    },
  };
}

/** The updates Ubuntu's own archives offer, which unattended-upgrades installs
 * by itself (`updates` in `policy.json`). Third-party archives are left out:
 * Docker and Tailscale stay at their pins. A pending update is normal for a
 * day; one that is still pending when unattended-upgrades has not run for
 * `updates.pendingFailDays` means the worker no longer keeps itself up to date.
 */
export async function updatesPendingCheck(
  run: Runner,
  now = Date.now()
): Promise<Check> {
  const id = 'worker:updates-pending';
  const origins = policy.updates.origins.join('|');
  const esm = policy.updates.esm ? '|UbuntuESM\\w*' : '';
  const offered = new RegExp(
    `^Inst \\S+ .*\\(\\S+ (?:Ubuntu${esm}):[^/\\s]+/\\S*-(?:${origins}|apps-security|infra-security)\\b`
  );
  const simulation = await run([
    'apt-get',
    '-s',
    '-o',
    'Debug::NoLocking=1',
    'dist-upgrade',
  ]);
  if (!simulation.ok)
    return {
      id,
      status: 'warn',
      summary: 'UPDATES_UNMEASURED: the pending updates could not be listed.',
      remedy: {
        action:
          'Run apt-get -s dist-upgrade on the worker; a package manager that does not answer needs repair before anything updates.',
      },
    };
  const pending = simulation.stdout
    .split('\n')
    .filter((line) => offered.test(line)).length;
  if (pending === 0)
    return {
      id,
      status: 'pass',
      summary: 'Every update Ubuntu offers is installed.',
    };
  const stamp = await run([
    'stat',
    '-c',
    '%Y',
    '/var/lib/apt/periodic/unattended-upgrades-stamp',
  ]);
  const seconds = Number(stamp.stdout.trim());
  const days =
    stamp.ok && /^\d+$/.test(stamp.stdout.trim())
      ? Math.max(0, Math.floor((now / 1000 - seconds) / DAY_SECONDS))
      : null;
  if (days !== null && days <= policy.updates.pendingFailDays)
    return {
      id,
      status: 'pass',
      summary: `${pending} updates will install at the next unattended run, which last ran ${days} days ago.`,
    };
  return {
    id,
    status: 'fail',
    summary: `UPDATES_NOT_INSTALLING: ${pending} updates are pending and unattended-upgrades ${days === null ? 'has never run' : `last ran ${days} days ago`}.`,
    remedy: {
      action:
        'Run converge for the worker: it declares the unattended-upgrades policy and the timers that run it. Then read journalctl -u apt-daily-upgrade on the worker if updates stay pending.',
      command: 'homelab converge --node <worker>',
    },
  };
}
