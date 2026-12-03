import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { miseDataDir } from './shell-path';

export const HANDOFF_COMMANDS = [
  'antigravity',
  'claude',
  'codex',
  'copilot',
  'cursor-agent',
  'gemini',
  'grok',
  'opencode',
] as const;

function realPath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function executable(path: string): string | undefined {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile() ? realPath(path) : undefined;
  } catch {
    return undefined;
  }
}

function within(path: string, directory: string): boolean {
  const subpath = relative(directory, path);
  return (
    subpath !== '..' && !subpath.startsWith(`..${sep}`) && !isAbsolute(subpath)
  );
}

/** Measure inherited PATH without loading project config or running an agent.
 * A clean machine can have no harness commands. Only flag commands currently
 * resolving through mise, including user-bin symlinks back into its installs.
 */
export function harnessHandoff(env = process.env, platform = process.platform) {
  const shadowed: string[] = [];
  const missing: string[] = [];
  if (platform !== 'darwin' && platform !== 'linux')
    return { shadowed, missing };

  const data = miseDataDir(platform, env);
  const shims = env['MISE_SHIMS_DIR'] || join(data, 'shims');
  const managed = [shims, join(data, 'installs')].flatMap((directory) => [
    directory,
    realPath(directory) ?? directory,
  ]);
  const path = (env['PATH'] ?? '').split(delimiter).filter(isAbsolute);
  for (const command of HANDOFF_COMMANDS) {
    // A user-bin symlink can point at a shim which itself links to mise.
    const shimTarget = executable(join(shims, command));
    const matches = path.flatMap((directory) => {
      const candidate = join(directory, command);
      const target = executable(candidate);
      if (!target) return [];
      const parent = realPath(directory) ?? directory;
      const viaMise =
        target === shimTarget ||
        managed.some((root) =>
          [candidate, join(parent, command), target].some((file) =>
            within(file, root)
          )
        );
      return [viaMise];
    });
    if (matches[0] === true) {
      (matches.includes(false) ? shadowed : missing).push(command);
    }
  }
  return { shadowed, missing };
}
