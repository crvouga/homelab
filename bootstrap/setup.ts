import {
  installedSelection,
  NO_SELECTION,
  workerToolset,
  type ToolSelection,
} from './worker-tools';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
/** Used by both OS bootstraps, homelab tools sync and homelab update. No workspace dependencies. */
import { setupStatus, setupFailureCode, type SetupPhase } from './setup-status';
import { spawnSync } from 'node:child_process';
import {
  assertManagedConfig,
  globalConfigDir,
  publishGlobalConfig,
  workspaceRoot,
} from './global-config';
import { configureShellPath } from './shell-path';
import { harnessHandoffChecks } from './doctor';
import { installNativeAws } from './native-aws';
import { installNativeT3 } from './native-t3';

/** Pauses before each further try of a download: a registry or release host
 * that answered with an error a moment ago usually answers the next call. */
const RETRY_PAUSES_SECONDS = [5, 20];

/**
 * Runs a command. One that fetches from the network is given `pauses`, the
 * seconds to wait before each further try, so a single failed download does
 * not fail the whole toolchain; the last failure is the one reported.
 */
export function run(args: string[], pauses: readonly number[] = []): void {
  for (let attempt = 0; ; attempt++) {
    const result = spawnSync(args[0]!, args.slice(1), {
      cwd: workspaceRoot,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status === 0) return;
    const pause = pauses[attempt];
    if (pause === undefined)
      throw new Error(`${args.join(' ')} failed (${result.status})`);
    console.error(
      `${args[0]} failed (${result.status}); trying again in ${pause}s.`
    );
    spawnSync('sleep', [String(pause)]);
  }
}

export async function syncTools(
  observe: (phase: SetupPhase) => void = () => {},
  worker = false,
  selection: ToolSelection = NO_SELECTION
): Promise<void> {
  observe('managed-config');
  const dir = globalConfigDir();
  assertManagedConfig(dir);
  // Reshimming can remove the only evidence of a command's previous owner.
  for (const check of harnessHandoffChecks())
    console.warn(`WARN ${check.id}: ${check.detail}`);
  observe('mise');
  const config = Bun.TOML.parse(
    readFileSync(join(workspaceRoot, 'mise.toml'), 'utf8')
  ) as { tools: Record<string, unknown>; vars: Record<string, unknown> };
  const selected = worker
    ? Object.keys(workerToolset(config.tools, config.vars, selection))
    : [];
  run(['mise', 'install', '--locked', ...selected], RETRY_PAUSES_SECONDS);
  observe('aws');
  if (!worker) await installNativeAws();
  observe('t3');
  await installNativeT3();
  observe('global-config');
  publishGlobalConfig(dir);
  run(['mise', 'reshim']);
  observe('shell');
  configureShellPath();
}

if (import.meta.main) {
  const flag = process.argv.indexOf('--status-file');
  const report = setupStatus(flag < 0 ? undefined : process.argv[flag + 1]);
  let phase: SetupPhase = 'managed-config';
  const worker = process.argv.includes('--worker');
  const node = process.argv.indexOf('--node');
  try {
    await syncTools(
      (current) => {
        phase = current;
        report(phase, 'running');
      },
      worker,
      // The tool profiles of the fleet configuration converge installed.
      worker && node >= 0
        ? installedSelection(process.argv[node + 1])
        : NO_SELECTION
    );
    if (!process.argv.includes('--tools-only')) {
      phase = 'dependencies';
      report(phase, 'running');
      run(
        [
          'mise',
          'exec',
          '--locked',
          '--',
          'bun',
          'install',
          '--frozen-lockfile',
        ],
        RETRY_PAUSES_SECONDS
      );
    }
    report(phase, 'passed');
  } catch (error) {
    report(phase, 'failed', setupFailureCode(error));
    // Subprocess errors may contain credentials.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `Shared toolchain phase ${phase} failed; inspect the declared installer prerequisites and retry.`
    );
  }
  console.log(
    'Shared toolchain installed globally. Reopen terminals/editors, or refresh this terminal with: exec "$SHELL" -l (Unix).'
  );
  console.log(
    'Verify: mise exec -- bun bootstrap/doctor.ts (add --docker to require a running Docker engine).'
  );
}
