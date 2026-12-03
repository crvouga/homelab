import {
  accessSync,
  constants,
  existsSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, sep } from 'node:path';
import type { Check } from './doctor';
import { miseDataDir } from './shell-path';

// Directory names from the retired fleet toolchain, used only as upgrade evidence.
const legacyInstalls = {
  claude: 'claude',
  codex: 'codex',
  copilot: 'copilot',
  'cursor-agent': 'http-cursor-agent',
  gemini: 'gemini',
  grok: 'http-grok',
  opencode: 'aqua-anomalyco-opencode',
};

export function harnessHandoffChecks(
  env = process.env,
  home = homedir()
): Check[] {
  if (process.platform === 'win32') return [];
  const data = miseDataDir(process.platform, env, home);
  const shims = env['MISE_SHIMS_DIR'] || join(data, 'shims');
  const launchers = join(home, '.local/share/personal/fleet/agent-commands');
  const search = [
    ...new Set([
      shims,
      join(home, '.local/bin'),
      ...(env['PATH'] ?? '').split(delimiter),
    ]),
  ].filter(isAbsolute);
  const checks: Check[] = [];

  for (const [command, tool] of Object.entries(legacyInstalls)) {
    const install = join(data, 'installs', tool);
    const candidates = search
      .map((dir) => join(dir, command))
      .filter(executable);
    const isExternal = (path: string) => {
      const target = realpathSync(path);
      return (
        path !== join(launchers, command) &&
        !target.startsWith(install + sep) &&
        !target.startsWith(shims + sep) &&
        target.split(sep).at(-1) !== 'mise'
      );
    };
    const external = candidates.find((path) => {
      // A vendor may replace a link while updating its installation.
      try {
        return isExternal(path);
      } catch {
        return false;
      }
    });
    const shim = join(shims, command);
    const staleShim = candidates.includes(shim) && external !== shim;
    if (
      !staleShim &&
      !existsSync(install) &&
      !existsSync(join(launchers, command))
    )
      continue;
    checks.push({
      id: `harness-owner-${command}`,
      status: !external || staleShim ? 'warn' : 'pass',
      detail: !external
        ? 'missing-owner'
        : staleShim
          ? 'stale-shim'
          : 'external-owner',
    });
  }
  return checks;
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function handoffRemedy(
  command: string,
  detail: unknown
): string | undefined {
  if (!Object.hasOwn(legacyInstalls, command)) return undefined;
  return detail === 'stale-shim'
    ? `Run homelab converge, then open a new shell and verify ${command} in T3 Code.`
    : `Use T3 Code or your external harness manager to install or expose ${command}, then verify it from a new shell and in T3 Code.`;
}
