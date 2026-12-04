import policy from '../ansible/ubuntu/policy.json';
import type { Check, Runner } from './types';

export const SYSTEMD_WATCHDOG_CONFIG =
  '/etc/systemd/system.conf.d/60-personal-fleet.conf';
export const GRUB_RECOVERY_CONFIG = '/etc/default/grub.d/60-personal-fleet.cfg';
export const CONNECTIVITY_WATCHDOG_TIMER =
  'personal-fleet-connectivity-watchdog.timer';

const REMEDY = {
  action:
    'Run homelab converge to apply the unattended recovery policy (kernel panic/lockup reboot, systemd hardware watchdog, GRUB unattended boot, connectivity watchdog and remote-access OOM protection), then rerun homelab check --workers.',
  command: 'homelab converge --node <worker>',
};

function hasIniSetting(
  content: string,
  key: string,
  expected: string
): boolean {
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedVal = expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*${escapedKey}\\s*=\\s*${escapedVal}\\s*$`, 'm').test(
    content
  );
}

async function hasKernelPanicRecovery(run: Runner): Promise<boolean> {
  const expected = policy.unattendedRecovery;
  const sysctl = await run([
    '/usr/sbin/sysctl',
    '-n',
    'kernel.panic',
    'kernel.panic_on_oops',
    'kernel.softlockup_panic',
  ]);
  if (!sysctl.ok) return false;
  const lines = sysctl.stdout
    .trim()
    .split('\n')
    .map((line) => line.trim());
  const want = [
    String(expected.kernelPanicSeconds),
    String(expected.panicOnOops),
    String(expected.softlockupPanic),
  ];
  return want.every((value, index) => lines[index] === value);
}

async function hasSystemdWatchdog(run: Runner): Promise<boolean> {
  const expected = policy.unattendedRecovery;
  const watchdog = await run(['cat', SYSTEMD_WATCHDOG_CONFIG]);
  return (
    watchdog.ok &&
    hasIniSetting(
      watchdog.stdout,
      'RuntimeWatchdogSec',
      expected.runtimeWatchdogSec
    ) &&
    hasIniSetting(
      watchdog.stdout,
      'RebootWatchdogSec',
      expected.rebootWatchdogSec
    )
  );
}

async function hasGrubUnattendedBoot(run: Runner): Promise<boolean> {
  const hasGrub = await run(['test', '-f', '/etc/default/grub']);
  if (!hasGrub.ok) return true;
  const grub = await run(['cat', GRUB_RECOVERY_CONFIG]);
  const timeout = String(policy.unattendedRecovery.grubTimeoutSeconds);
  return (
    grub.ok &&
    new RegExp(`^GRUB_RECORDFAIL_TIMEOUT=${timeout}$`, 'm').test(grub.stdout) &&
    grub.stdout.includes('fsck.repair=yes')
  );
}

async function hasConnectivityWatchdog(run: Runner): Promise<boolean> {
  const timer = await run([
    'systemctl',
    'is-active',
    CONNECTIVITY_WATCHDOG_TIMER,
  ]);
  const script = await run([
    'test',
    '-r',
    policy.unattendedRecovery.connectivityWatchdog.script,
  ]);
  return timer.ok && script.ok;
}

async function missingOomProtections(run: Runner): Promise<string[]> {
  const missing: string[] = [];
  for (const service of policy.remoteAccessServices) {
    const oom = await run([
      'systemctl',
      'show',
      `${service}.service`,
      '--property=OOMScoreAdjust',
      '--value',
    ]);
    if (!oom.ok || oom.stdout.trim() !== '-1000')
      missing.push(`oom-protection-${service}`);
  }
  return missing;
}

/** Measure unattended remote-server recovery settings on an Ubuntu worker:
 * kernel panic/oops/softlockup auto-reboot, systemd hardware watchdog drop-in,
 * GRUB recordfail/fsck.repair config (when GRUB is present), connectivity
 * self-healing watchdog timer, and OOM protection for remote-access services. */
export async function unattendedRecoveryCheck(run: Runner): Promise<Check> {
  const id = 'worker:unattended-recovery';
  const missing: string[] = [];

  if (!(await hasKernelPanicRecovery(run)))
    missing.push('kernel-panic-recovery');
  if (!(await hasSystemdWatchdog(run))) missing.push('systemd-watchdog');
  if (!(await hasGrubUnattendedBoot(run))) missing.push('grub-unattended-boot');
  if (!(await hasConnectivityWatchdog(run)))
    missing.push('connectivity-watchdog');
  missing.push(...(await missingOomProtections(run)));

  if (missing.length > 0)
    return {
      id,
      status: 'fail',
      summary: `UNATTENDED_RECOVERY_INCOMPLETE: missing ${missing.join(', ')}.`,
      remedy: REMEDY,
    };

  return {
    id,
    status: 'pass',
    summary:
      'Kernel panic/lockup reboot, systemd hardware watchdog, unattended GRUB boot, connectivity watchdog and remote-access OOM protection are configured.',
  };
}
