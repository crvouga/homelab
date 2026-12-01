import policy from '../../ansible/ubuntu/policy.json';
import type { Check, Runner } from '../types';

interface Run {
  seconds?: number;
  peak_mib?: number;
  deferred?: number;
}

/** The work-in-progress guard (`ansible/ubuntu/wip-guard.py`) ends each run
 * with one JSON `run` line. A run that takes minutes or gigabytes competes
 * with T3 and the agents on a busy worker, so this reads those of the last 24
 * hours and warns when one ran too long or held too much memory. Only the
 * numbers are read, never a worktree path. */
export async function wipGuardCheck(run: Runner): Promise<Check> {
  const id = 'worker:wip-guard';
  const limits = policy.resourceSafety.wipGuard;
  const logged = await run([
    'journalctl',
    '--user',
    '--quiet',
    '--unit=personal-worker-wip-guard.service',
    '--since=24 hours ago',
    '--output=cat',
    '--grep="event": "run"',
    '--lines=1000',
  ]);
  // journalctl exits 1 when --grep found nothing.
  if (!logged.ok && (logged.stderr.trim() || logged.reason !== 'exit'))
    return {
      id,
      status: 'warn',
      summary: 'Recent runs of the work-in-progress guard could not be read.',
    };
  const runs: Run[] = [];
  for (const line of logged.stdout.split('\n')) {
    try {
      const value = JSON.parse(line) as Run & { event?: string };
      if (value.event === 'run') runs.push(value);
    } catch {
      /* Not a run summary. */
    }
  }
  const slow = runs.filter(
    (entry) => (entry.seconds ?? 0) > limits.slowRunSeconds
  );
  const heavy = runs.filter(
    (entry) => (entry.peak_mib ?? 0) > limits.peakWarnMiB
  );
  if (!slow.length && !heavy.length)
    return {
      id,
      status: 'pass',
      summary: `${runs.length} runs of the work-in-progress guard in the last 24 hours stayed within ${limits.slowRunSeconds} seconds and ${limits.peakWarnMiB} MiB.`,
    };
  return {
    id,
    status: 'warn',
    summary: `WIP_GUARD_HEAVY: of ${runs.length} runs of the work-in-progress guard in the last 24 hours, ${slow.length} took more than ${limits.slowRunSeconds} seconds and ${heavy.length} used more than ${limits.peakWarnMiB} MiB.`,
    remedy: {
      action:
        'Read the run lines of personal-worker-wip-guard.service (journalctl --user -u personal-worker-wip-guard.service): the worktree that was slow to read is the one with a large tree of files Git does not ignore. Ignore its build output or remove the worktree.',
    },
  };
}
