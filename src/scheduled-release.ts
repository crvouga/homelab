// The opt-in schedule runs this file from the exact release that installed it.
// Each tick stages the registry release separately so a failed install or
// converge leaves the installed scheduler available for retry or recovery.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import {
  installReleaseCommand,
  publishedRelease,
  release,
  scheduledCommand,
} from './cli/fleet-sync-schedule';
import { packageInfo } from './package-info';

type Execute = (
  args: string[],
  stage: 'install' | 'converge'
) => Promise<boolean>;

export async function followRelease(
  name: string,
  execute: Execute
): Promise<string | null> {
  const prefix = mkdtempSync(join(tmpdir(), 'homelab-release-'));
  const cleanup = () => {
    rmSync(prefix, { recursive: true, force: true });
  };
  const onSignal = () => {
    cleanup();
    process.exit(1);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    writeFileSync(join(prefix, 'package.json'), '{"private":true}\n', 'utf8');
    const installed = await execute(
      installReleaseCommand(prefix, name, 'latest'),
      'install'
    );
    if (!installed) return 'SCHEDULE_RELEASE_INSTALL_FAILED';
    const root = join(prefix, 'node_modules', name);
    const candidate = release(root);
    if (
      candidate.name !== name ||
      !publishedRelease(candidate) ||
      !candidate.bin
    )
      return 'SCHEDULE_RELEASE_INVALID';
    const realRoot = realpathSync(root);
    const realBin = realpathSync(resolve(root, candidate.bin));
    if (!realBin.startsWith(realRoot + sep)) return 'SCHEDULE_RELEASE_INVALID';
    const ok = await execute(
      [
        ...scheduledCommand(candidate, candidate.revision!, prefix).slice(1),
        '--no-restart-busy',
        '--no-wait',
      ],
      'converge'
    );
    return ok ? null : 'SCHEDULE_RELEASE_CONVERGE_FAILED';
  } catch {
    return 'SCHEDULE_RELEASE_INVALID';
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    cleanup();
  }
}

if (import.meta.main) {
  const code = await followRelease(
    packageInfo().name,
    async (args, stage) =>
      spawnSync(args[0]!, args.slice(1), {
        stdio: stage === 'install' ? 'ignore' : 'inherit',
        timeout: stage === 'install' ? 120_000 : 1_800_000,
      }).status === 0
  );
  if (code) {
    console.error(
      JSON.stringify({
        ok: false,
        code,
        remedy:
          'Retry the schedule or run homelab converge --schedule enable --apply --yes from the project with the desired pinned release.',
      })
    );
    process.exitCode = 1;
  }
}
