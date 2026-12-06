import { isRevision } from './machine/state';
import { runCommand } from './runner';
import { fleet } from './fleet-config';
import { convergeManager } from './cli/fleet-sync-manager';
import type { Check } from './types';

/** Local manager convergence entrypoint invoked by the manager pull agent
 * (`dev.homelab.manager-pull`). Runs `convergeManager` at the pulled revision
 * and prints structured `{ version: 1, checks }` evidence on stdout.
 */
async function main(): Promise<Check[]> {
  const [revision] = process.argv.slice(2);
  if (!isRevision(revision)) throw new Error('Invalid revision.');
  const workspace = process.cwd();
  const report = await convergeManager(
    fleet,
    { revision, apply: true, workspace },
    runCommand
  );
  return report.checks;
}

if (import.meta.main) {
  const checks = await main().catch((): Check[] => [
    {
      id: 'configuration:operation',
      status: 'fail',
      summary: 'REMOTE_CONFIGURATION_INCOMPLETE',
    },
  ]);
  process.stdout.write(JSON.stringify({ version: 1, checks }));
}
