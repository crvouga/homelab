import type { Check, CommandOptions, Runner } from '../types';
import { runAnsibleWithReceipt, type Receipt } from './ansible-receipt';

/** Cold snapshot indexes and packages can exceed fifteen minutes. Keep the
 * installation bounded without cutting it off at the old cold-start deadline.
 * Other playbooks retain their own budgets.
 */
export async function ubuntuBaseline(
  run: Runner,
  playbook: string,
  options: CommandOptions & { input: string },
  receipt: Receipt
): Promise<{ cached: boolean; checks: Check[] }> {
  const result = await runAnsibleWithReceipt(
    run,
    playbook,
    { ...options, timeoutMs: 30 * 60_000 },
    receipt
  );
  const summary = result.ok
    ? result.cached
      ? 'Ubuntu baseline unchanged since its last successful apply and its services are active (re-applied in full at least daily).'
      : 'Ubuntu baseline tasks completed, including always-on service recovery; effective boot/session policies require separate verification.'
    : result.reason === 'timeout'
      ? 'UBUNTU_BASELINE_TIMEOUT'
      : 'UBUNTU_BASELINE_INCOMPLETE';
  return {
    cached: result.cached,
    checks: [
      {
        id: 'ubuntu:baseline',
        status: result.ok ? 'pass' : 'fail',
        summary,
        ...(result.ok && result.cached ? { reused: 'receipt' as const } : {}),
        ...(result.reason === 'timeout'
          ? {
              remedy: {
                action:
                  'The Ubuntu baseline reached its bounded installation deadline. Check snapshot connectivity and package-manager activity, then run homelab converge.',
                command: 'homelab converge',
              },
            }
          : {}),
      },
    ],
  };
}
