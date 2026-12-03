import {
  NO_SELECTION,
  parseSelectionArguments,
  workerToolset,
  type ToolSelection,
} from './worker-tools';
/** Read-only toolchain checks; no logins, installations or changes to Docker. */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  AGENT_WORKTREE_ROOTS,
  globalConfigDir,
  globalConfigStanding,
  workspaceRoot,
  type GlobalConfigStanding,
} from './global-config';

import { harnessHandoff } from './harness-handoff';

type Tool = string | { version: string; lazy?: boolean; os?: string[] };
type Config = {
  min_version?: unknown;
  tools: Record<string, Tool>;
  vars?: Record<string, unknown>;
};
export type Check = {
  id: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
};
export type Runner = (command: string[]) => { ok: boolean; output: string };
const COMMANDS: Record<string, string> = {
  'npm:@yarnpkg/cli-dist': 'yarn',
  'npm:vercel': 'vercel',
  'npm:wrangler': 'wrangler',
  'docker-cli': 'docker',
  opentofu: 'tofu',
  ripgrep: 'rg',
  rust: 'rustc',
  'npm:@devcontainers/cli': 'devcontainer',
};
const VERSION_ARGS: Record<string, string[]> = {
  tmux: ['-V'],
  go: ['version'],
  gitleaks: ['version'],
  kubectl: ['version', '--client=true', '--output=json'],
  helm: ['version', '--short'],
};
/** The version a tool prints, where it differs from its mise pin. */
const PRINTED: Record<string, (pin: string) => string> = {
  // temurin-25.0.5+8.0.LTS prints as 25.0.5.
  java: (pin) => pin.replace(/^[a-z]+-/, '').replace(/\+.*$/, ''),
};
const run: Runner = (command) => {
  const result = spawnSync(command[0]!, command.slice(1), {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
    cwd: tmpdir(),
  });
  return {
    ok: result.status === 0,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim(),
  };
};

/** mise's `os` names for the platforms it installs a tool on. */
const MISE_OS: Record<string, string> = {
  darwin: 'macos',
  linux: 'linux',
  win32: 'windows',
};
/** Installed on Windows by a native installer (native-aws.ts), not by mise. */
const NATIVE_WINDOWS = new Set(['aws']);

function unavailable(id: string, tool: Tool, platform: string): boolean {
  if (typeof tool === 'string' || !tool.os) return false;
  if (platform === 'win32' && NATIVE_WINDOWS.has(id)) return false;
  return !tool.os.includes(MISE_OS[platform] ?? platform);
}

export function toolChecks(
  tools: Record<string, Tool>,
  execute: Runner = run,
  platform: string = process.platform
): Check[] {
  const checks: Check[] = [];
  for (const [id, tool] of Object.entries(tools)) {
    if (typeof tool !== 'string' && tool.lazy) continue;
    // A tool pinned only for other platforms has no artifact to verify here.
    if (unavailable(id, tool, platform)) continue;
    const pin = typeof tool === 'string' ? tool : tool.version;
    const version = PRINTED[id]?.(pin) ?? pin;
    const command = COMMANDS[id] ?? id;
    const result = execute([command, ...(VERSION_ARGS[id] ?? ['--version'])]);
    const exact = new RegExp(
      `(?:^|[^0-9])${version.replaceAll('.', '\\.')}($|(?![0-9]|\\.[0-9]))`
    );
    const matches = result.ok && exact.test(result.output);
    checks.push({
      id,
      status: matches ? 'pass' : 'fail',
      detail: matches
        ? version
        : `Expected ${command} ${version}; run homelab tools sync and reopen the shell. Check for competing PATH entries.`,
    });
  }
  for (const command of ['git', 'npm']) {
    const result = execute([command, '--version']);
    checks.push({
      id: command,
      status: result.ok ? 'pass' : 'fail',
      detail: result.ok
        ? result.output
        : `Missing ${command}; rerun the OS bootstrap.`,
    });
  }
  return checks;
}

export function dockerChecks(
  required: boolean,
  execute: Runner = run
): Check[] {
  return [
    ['docker-engine', ['docker', 'info', '--format', '{{.ServerVersion}}']],
    ['docker-compose', ['docker', 'compose', 'version']],
    ['docker-buildx', ['docker', 'buildx', 'version']],
  ].map(([id, command]) => {
    const result = execute(command as string[]);
    return {
      id: id as string,
      status: result.ok ? 'pass' : required ? 'fail' : 'warn',
      detail: result.ok
        ? result.output
        : 'Install/start Docker Desktop or Docker Engine with Compose + Buildx. See docs/machine-setup.md.',
    };
  });
}

/** The numbers of a mise release, or null for anything else. */
function release(text: string | undefined): number[] | null {
  return text && /^\d+(?:\.\d+){1,3}$/.test(text)
    ? text.split('.').map(Number)
    : null;
}

/** Whether `first` is a newer release than `second`. */
function newer(first: number[], second: number[]): boolean {
  for (let index = 0; index < Math.max(first.length, second.length); index++) {
    const difference = (first[index] ?? 0) - (second[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

/** What the doctor says when the machine runs a newer mise than the
 * checkout pins: installing the pin would be a downgrade, and the bootstrap
 * never makes one unasked.
 */
export const TOOLCHAIN_DOWNGRADE = 'TOOLCHAIN_DOWNGRADE';

/** mise itself against `min_version`, which is a minimum. The pinned release
 * passes. A newer one is a warning: the bootstrap kept it rather than
 * replace it with the older pinned one, because every other checkout on the
 * machine whose pin is newer needs it. An older one fails: mise refuses to
 * run this checkout's tools.
 */
export function miseCheck(pinned: unknown, execute: Runner = run): Check {
  const result = execute(['mise', '--version']);
  const installed = result.ok ? result.output.split(/\s+/)[0] : undefined;
  const pin = release(typeof pinned === 'string' ? pinned : undefined);
  const found = release(installed);
  if (!pin || !found)
    return {
      id: 'mise',
      status: 'fail',
      detail: pin
        ? 'mise did not report its version; rerun the OS bootstrap.'
        : 'mise.toml does not pin mise (min_version).',
    };
  if (newer(found, pin))
    return {
      id: 'mise',
      status: 'warn',
      detail: `${TOOLCHAIN_DOWNGRADE}: this checkout pins mise ${String(pinned)} and the machine runs the newer ${installed}, which the bootstrap keeps. bash bootstrap/bootstrap.sh --allow-mise-downgrade installs the older one.`,
    };
  return newer(pin, found)
    ? {
        id: 'mise',
        status: 'fail',
        detail: `Expected mise ${String(pinned)} or newer; rerun the OS bootstrap.`,
      }
    : { id: 'mise', status: 'pass', detail: installed! };
}

/** Agent worktree roots must be trusted, or every mise shim fails there. */
export function worktreeTrustCheck(
  execute: Runner = run,
  home: string = homedir()
): Check {
  const expand = (path: string) =>
    path === '~' || path.startsWith('~/') ? home + path.slice(1) : path;
  const result = execute(['mise', 'settings', 'get', 'trusted_config_paths']);
  let trusted: string[] = [];
  try {
    const parsed: unknown = result.ok ? JSON.parse(result.output) : [];
    if (Array.isArray(parsed))
      trusted = parsed.filter((p): p is string => typeof p === 'string');
  } catch {
    trusted = [];
  }
  const have = new Set(trusted.map(expand));
  const missing = AGENT_WORKTREE_ROOTS.filter(
    (root) => !have.has(expand(root))
  );
  return {
    id: 'agent-worktree-trust',
    status: missing.length ? 'fail' : 'pass',
    detail: missing.length
      ? `mise does not trust ${missing.join(', ')}; mise-managed project tools can fail in new worktrees there. Run homelab tools sync.`
      : AGENT_WORKTREE_ROOTS.join(', '),
  };
}

const STANDING: Record<GlobalConfigStanding, string> = {
  published: 'Published by homelab from this revision.',
  missing: 'There is no global mise configuration.',
  replaced:
    'Another project or tool replaced the global mise configuration homelab publishes.',
  changed:
    'The global mise configuration is not the one this revision publishes.',
};

/** On a fleet machine the global mise configuration belongs to homelab.
 * When anything else replaced it, its pins and the trusted agent worktree
 * roots are gone until the next converge.
 */
export function globalConfigCheck(
  dir?: string,
  root: string = workspaceRoot
): Check {
  let standing: GlobalConfigStanding;
  try {
    standing = globalConfigStanding(dir ?? globalConfigDir(), root);
  } catch {
    return {
      id: 'global-mise-config',
      status: 'fail',
      detail:
        'MISE_GLOBAL_CONFIG_FILE moves the global mise configuration away from the one homelab publishes; unset it.',
    };
  }
  return {
    id: 'global-mise-config',
    status: standing === 'published' ? 'pass' : 'fail',
    detail:
      standing === 'published'
        ? STANDING[standing]
        : `${STANDING[standing]} Run converge; projects pin their own tools in a project mise.toml and never publish a global one.`,
  };
}

/** A worker installs every tool it selects, lazy or not, so each is checked. */
function installed(tools: Record<string, Tool>): Record<string, Tool> {
  return Object.fromEntries(
    Object.entries(tools).map(([id, tool]) => [
      id,
      typeof tool === 'string' ? tool : { ...tool, lazy: false },
    ])
  );
}

export const HANDOFF_REMEDIES = {
  'harness-path-shadowed':
    "Put the external owner's executable directory ahead of mise on PATH, then verify a fresh login shell.",
  'harness-owner-missing':
    'Use T3 Code or the chosen meta-harness to make its executable available on PATH, then verify a fresh login shell.',
};

export function harnessHandoffChecks(
  env = process.env,
  platform = process.platform
): Check[] {
  const { shadowed, missing } = harnessHandoff(env, platform);
  const groups = {
    'harness-path-shadowed': shadowed,
    'harness-owner-missing': missing,
  } as const;
  return Object.entries(groups).flatMap(([key, commands]) => {
    if (!commands.length) return [];
    const id = key as keyof typeof HANDOFF_REMEDIES;
    return [
      {
        id,
        status: 'warn',
        detail: `${commands.join(', ')}: ${HANDOFF_REMEDIES[id]}`,
      },
    ];
  });
}

export function checkMachine(
  requireDocker = false,
  worker = false,
  selection: ToolSelection = NO_SELECTION
): Check[] {
  const config = Bun.TOML.parse(
    readFileSync(join(workspaceRoot, 'mise.toml'), 'utf8')
  ) as Config;
  const auth = run(['gh', 'auth', 'status']);
  return [
    ...toolChecks(
      worker
        ? installed(workerToolset(config.tools, config.vars ?? {}, selection))
        : config.tools
    ),
    ...dockerChecks(requireDocker),
    miseCheck(config.min_version),
    worktreeTrustCheck(),
    globalConfigCheck(),
    ...harnessHandoffChecks(),
    {
      id: 'github-auth',
      status: auth.ok ? 'pass' : 'warn',
      detail: auth.ok
        ? 'Authenticated'
        : 'Run gh auth login, then gh auth setup-git.',
    },
  ];
}

if (import.meta.main) {
  const checks = checkMachine(
    process.argv.includes('--docker'),
    process.argv.includes('--worker'),
    parseSelectionArguments(process.argv)
  );
  const ok = checks.every((check) => check.status !== 'fail');
  if (process.argv.includes('--json'))
    console.log(JSON.stringify({ ok, checks }, null, 2));
  else
    for (const check of checks)
      console.log(`${check.status.toUpperCase()} ${check.id}: ${check.detail}`);
  process.exitCode = ok ? 0 : 1;
}
