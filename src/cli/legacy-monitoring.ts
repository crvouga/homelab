import { join } from 'node:path';
import { PACKAGE_ROOT } from '../package-info';
import { runAnsible } from '../platform/ansible';
import type { Runner } from '../types';
import type { CommandOutcome } from './contracts';

/** A local migration with no enrollment, tool upgrade or service restart. */
export async function retireLegacyMonitoring(
  options: { dryRun?: boolean },
  run: Runner
): Promise<CommandOutcome> {
  const result = await runAnsible(
    run,
    join(PACKAGE_ROOT, 'ansible/macos/legacy-monitoring.yml'),
    {
      input: '{}',
      check: options.dryRun === true,
      timeoutMs: 60_000,
    }
  );
  const summary = result.ok
    ? options.dryRun
      ? 'Legacy monitoring retirement preview passed; no jobs changed.'
      : 'Legacy monitoring retired; the replacement kept its running process.'
    : 'Legacy monitoring retirement refused or failed. Inspect the migration playbook in check mode; the replacement must be running.';
  return {
    exitCode: result.ok ? 0 : 1,
    data: {
      version: 1,
      ok: result.ok,
      checks: [
        {
          id: 'manager:playbook',
          status: result.ok ? 'pass' : 'fail',
          summary,
        },
      ],
    },
    text: summary,
  };
}
