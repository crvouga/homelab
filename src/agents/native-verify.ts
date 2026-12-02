import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentPlatform } from '../platform';
import { agentRoot, render } from './render';
import { select } from './registry';
import type { Check, Runner } from '../types';
import { pinnedPath } from './toolchain';
import { registry } from './registry';
import type { Account } from './accounts';
import { accountSessionChecks, type Instance } from '../accounts/sessions';
import {
  cacheKey,
  cachedCheck,
  sourceKey,
  type VerifyCache,
} from './verify-cache';

/** A session check starts the tracked launcher and asks the pinned CLI only
 * for its version. That proves the launcher, the node's Vault session, the
 * rendered profile and the binary without one request to a provider.
 */
const PROBE = ['--version'];

/** Every agent T3 offers on every node, launched exactly as T3 launches it:
 * through the tracked wrapper that injects the shared credential. `pin` names
 * the mise.toml tool whose locked version the installed binary must report.
 */
export const NATIVE_AGENTS = [
  {
    name: 'claude',
    binary: 'claude',
    pin: 'claude',
    wrapper: 'claude-proxy.ts',
    // T3's binaryPath: the Claude Agent SDK runs a `.ts` path with node.
    launcher: 'claude-proxy',
    args: PROBE,
  },
  {
    name: 'codex',
    binary: 'codex',
    pin: 'codex',
    wrapper: 'codex-proxy.ts',
    launcher: 'codex-proxy.ts',
    args: PROBE,
  },
  {
    name: 'grok',
    binary: 'grok',
    pin: 'http:grok',
    wrapper: 'grok-proxy.ts',
    launcher: 'grok-proxy.ts',
    args: PROBE,
  },
  {
    name: 'muse',
    binary: 'opencode',
    pin: 'aqua:anomalyco/opencode',
    wrapper: 'opencode-proxy.ts',
    launcher: 'opencode-proxy.ts',
    args: PROBE,
  },
] as const;

type Agent = (typeof NATIVE_AGENTS)[number];

export const ADDITIONAL_PROVIDER_CLIS = ['gemini', 'copilot'] as const;

/** The user service T3 runs as on a desktop worker, and so the environment
 * every agent it starts inherits. A headless worker's is
 * `t3code-headless.service` (`options.t3Unit`).
 */
export const T3_SERVICE = 't3code-desktop.service';

/** How a session is launched: by the sync, through Bun on the pinned PATH,
 * or exactly as the T3 service starts it, with that service's environment
 * and nothing of the sync's.
 */
type Launch =
  | { kind: 'sync'; env: Record<string, string> }
  | { kind: 'service'; env: Record<string, string> }
  | { kind: 'incomplete' };

/** Variables an agent session or a launcher sets for the tool it starts:
 * the account and node it is pinned to, the proxy key and base URL, the
 * tool's own home and configuration. A sync started inside an agent session
 * inherits them; none of them may reach a launch, or every session would be
 * pinned to the calling session's account and tool.
 */
const LAUNCHER_PREFIXES = [
  'WS_AGENT_',
  'CLIPROXY_',
  'ANTHROPIC_',
  'CLAUDE_CODE_',
  'CODEX_',
  'OPENCODE_',
  'GROK_',
  'GEMINI_',
  'GOOGLE_GEMINI_',
  'GOOGLE_GENAI_',
  'AGY_',
  'OPENAI_',
  'XAI_',
];
const LAUNCHER_NAMES = new Set(['CLAUDECODE', 'DISABLE_AUTOUPDATER']);

/** What the sync launches an agent tool with, wherever the sync was started:
 * the environment it inherited without any launcher variable, and the pinned
 * tools first on PATH. Launched with this alone (`isolatedEnv`), never on top
 * of the sync's own environment.
 */
export function syncLaunchEnvironment(
  inherited: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(inherited))
    if (
      value !== undefined &&
      !LAUNCHER_NAMES.has(name) &&
      !LAUNCHER_PREFIXES.some((prefix) => name.startsWith(prefix))
    )
      env[name] = value;
  env['PATH'] = pinnedPath(inherited);
  return env;
}

/** Same versions everywhere (from the shared mise.lock) and a working signed-in
 * session through each T3 launcher. Agents run concurrently and are bounded.
 * With `t3Service` (a Linux worker), sessions run in the environment of the
 * T3 user service, where T3 itself starts them, not in the sync's.
 */
export async function verifyNativeAgents(
  node: string,
  workspace: string,
  run: Runner,
  options: {
    /** Proxy routes already found out of quota; their sessions are not run. */
    outOfQuota?: Set<string>;
    cache?: VerifyCache;
    t3Service?: boolean;
    /** The user unit of that service: the desktop app's by default, the
     * server's on a headless worker. */
    t3Unit?: string;
    /** The proxy's accounts and what this node offers. Every cached result
     * is keyed on the roster version and the client key's version, so any
     * account change or key rotation re-verifies at once.
     */
    accounts?: AccountContext;
    /** Where the agent profiles are rendered; this user's by default. */
    profiles?: string;
    /** The environment the sync was started in; its own by default. */
    inherited?: NodeJS.ProcessEnv;
  } = {}
): Promise<Check[]> {
  const { outOfQuota = new Set<string>(), cache = {} } = options;
  const profiles =
    options.profiles ?? agentRoot(homedir(), currentPlatform().name);
  const pins = parsePins(await readFile(join(workspace, 'mise.toml'), 'utf8'));
  const sync = syncLaunchEnvironment(options.inherited);
  const environment = options.t3Service
    ? await serviceLaunch(run, sync, options.t3Unit ?? T3_SERVICE)
    : { launch: { kind: 'sync', env: sync } as Launch, checks: [] };
  const { launch } = environment;
  const cwd = await mkdtemp(join(tmpdir(), 'fleet-agents-'));
  try {
    const keys = new Map<string, string>();
    const results = await Promise.all(
      NATIVE_AGENTS.map(async (agent) => {
        const key = cacheKey(
          node,
          agent,
          pins[agent.pin] ?? '',
          registry,
          launch.kind,
          await sourceKey(workspace, launcherSources(workspace, agent)),
          options.accounts?.rosterVersion ?? '',
          options.accounts?.keyVersion ?? '',
          await configurationKey(profiles, node, agent.binary)
        );
        keys.set(agent.binary, key);
        return [
          await versionCheck(agent, pins[agent.pin], run, sync),
          outOfQuota.has(agent.name)
            ? quotaPass(agent)
            : launch.kind === 'incomplete'
              ? incompleteSession(agent, options.t3Unit ?? T3_SERVICE)
              : await cachedCheck(
                  `agent-${node}-${agent.name}`,
                  key,
                  () =>
                    sessionCheck(agent, { node, workspace, cwd, launch }, run),
                  cache
                ),
        ];
      })
    );
    const accounts =
      options.accounts && launch.kind !== 'incomplete'
        ? accountSessionChecks(options.accounts.live, options.accounts.exposed)
        : [];
    const extraVersions = await Promise.all(
      ADDITIONAL_PROVIDER_CLIS.map((binary) =>
        versionCheck(
          { name: binary, binary, pin: binary },
          pins[binary],
          run,
          sync
        )
      )
    );
    return [
      ...environment.checks,
      ...results.flat(),
      ...extraVersions,
      ...accounts,
    ];
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

export interface AccountContext {
  live: Account[];
  exposed: Instance[];
  rosterVersion: string;
  keyVersion: string;
}

/** Reads `tool = "x"` and `"tool" = { version = "x", ... }` pins. */
export function parsePins(source: string): Record<string, string> {
  const pins: Record<string, string> = {};
  const pattern =
    /^"?([A-Za-z0-9:@/._-]+)"?\s*=\s*(?:"([^"]+)"|\{[^\n]*?\bversion\s*=\s*"([^"]+)")/gm;
  for (const match of source.matchAll(pattern))
    pins[match[1]!] = (match[2] ?? match[3])!;
  return pins;
}

/** Self-healing: a binary that drifted from the lock (a vendor self-updater
 * rewrote it) is reinstalled from the locked artifact, then checked again.
 */
async function versionCheck(
  agent: { name: string; binary: string; pin: string },
  pin: string | undefined,
  run: Runner,
  env: Record<string, string>
): Promise<Check> {
  const observe = async () => {
    const result = await run([agent.binary, '--version'], {
      env,
      isolatedEnv: true,
      timeoutMs: 30_000,
    });
    return result.ok
      ? /(?:^|[\s/])v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)(?=\.?(?:[\s)]|$))/m.exec(
          result.stdout
        )?.[1]
      : undefined;
  };
  let observed = await observe();
  if (observed !== pin && pin) {
    await run(
      ['mise', 'install', '--locked', '--force', `${agent.pin}@${pin}`],
      {
        timeoutMs: 600_000,
      }
    );
    observed = await observe();
  }
  const ok = Boolean(pin) && observed === pin;
  return {
    id: `agent:${agent.name}:version`,
    status: ok ? 'pass' : 'fail',
    summary: ok
      ? `${agent.binary} ${pin} matches the shared toolchain lock.`
      : 'AGENT_VERSION_MISMATCH',
    ...(ok
      ? {}
      : {
          remedy: {
            action: `Expected ${pin ?? 'unknown'}, observed ${observed ?? 'unavailable'}. Every node runs the ${agent.binary} pinned in mise.toml/mise.lock; reinstalling it from the lock failed. Inspect mise install --locked ${agent.pin} on this node; never install it with a vendor self-updater.`,
          },
        }),
  };
}

/** Quota is the account's, not the node's: no warning (as for providers). */
function quotaPass(agent: Agent): Check {
  return {
    id: `agent:${agent.name}:session`,
    status: 'pass',
    summary: `The shared ${agent.name} account is rate limited or out of quota; its session is checked again once it recovers.`,
  };
}

async function sessionCheck(
  agent: Agent,
  context: {
    node: string;
    workspace: string;
    cwd: string;
    launch: Exclude<Launch, { kind: 'incomplete' }>;
  },
  run: Runner
): Promise<Check> {
  const agents = join(context.workspace, 'agents');
  const command =
    context.launch.kind === 'service'
      ? [join(agents, agent.launcher), ...agent.args]
      : ['bun', join(agents, agent.wrapper), ...agent.args];
  const env = { ...context.launch.env, WS_AGENT_NODE: context.node };
  const launch = () =>
    run(command, {
      cwd: context.cwd,
      env,
      isolatedEnv: true,
      input: '',
      timeoutMs: 150_000,
    });
  let result = await launch();
  // One retry: a CLI's first launch on a node may still be initializing.
  if (!result.ok) result = await launch();
  const ok = result.ok;
  const summary = ok
    ? `${agent.name} starts through its T3 launcher with the shared key. No request was made to a provider.`
    : sessionFailure(result.stderr + result.stdout);
  return {
    id: `agent:${agent.name}:session`,
    status: ok ? 'pass' : 'fail',
    summary,
    ...(ok ? {} : { remedy: { action: sessionRemedy(agent) } }),
  };
}

/** The environment of the T3 user service: what its user manager holds
 * (PATH included) and what the unit adds. Every launcher starts with
 * `#!/usr/bin/env bun` or runs `bun`, so that PATH must find Bun.
 */
async function serviceLaunch(
  run: Runner,
  sync: Record<string, string>,
  service: string
): Promise<{ launch: Launch; checks: Check[] }> {
  const manager = await run(['systemctl', '--user', 'show-environment'], {
    timeoutMs: 15_000,
  });
  const unit = await run(
    [
      'systemctl',
      '--user',
      'show',
      service,
      '--property=Environment',
      '--value',
    ],
    { timeoutMs: 15_000 }
  );
  if (!manager.ok || !unit.ok)
    return {
      launch: { kind: 'sync', env: sync },
      checks: [
        environmentCheck(
          'warn',
          'AGENT_SERVICE_ENVIRONMENT_UNVERIFIED',
          'The environment of the T3 service could not be read, so sessions were launched from the sync instead. Inspect the user service manager of this worker: systemctl --user show-environment.'
        ),
      ],
    };
  const env = {
    ...parseAssignments(manager.stdout.split('\n')),
    ...parseAssignments(words(unit.stdout)),
  };
  const bun = await run(['/bin/sh', '-c', 'command -v bun'], {
    env,
    isolatedEnv: true,
    timeoutMs: 15_000,
  });
  if (!bun.ok)
    return {
      launch: { kind: 'incomplete' },
      checks: [
        environmentCheck(
          'fail',
          'AGENT_SERVICE_ENVIRONMENT_INCOMPLETE',
          incompleteRemedy(service)
        ),
      ],
    };
  return {
    launch: { kind: 'service', env },
    checks: [
      environmentCheck(
        'pass',
        'The T3 service environment finds Bun; every session was launched with it alone.'
      ),
    ],
  };
}

const incompleteRemedy = (service: string): string =>
  `The PATH of ${service} does not find Bun, so T3 cannot start any agent launcher even though they work from a shell. Put the pinned shims on the PATH of the user service manager through the baseline (never by hand), then run converge.`;

function environmentCheck(
  status: Check['status'],
  summary: string,
  remedy?: string
): Check {
  return {
    id: 'agent:service-environment',
    status,
    summary,
    ...(remedy ? { remedy: { action: remedy } } : {}),
  };
}

function incompleteSession(agent: Agent, service: string): Check {
  return {
    id: `agent:${agent.name}:session`,
    status: 'fail',
    summary: 'AGENT_SERVICE_ENVIRONMENT_INCOMPLETE',
    remedy: { action: incompleteRemedy(service) },
  };
}

/** `KEY=value` lines or words; a value systemd quoted loses its quotes. */
function parseAssignments(entries: string[]): Record<string, string> {
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(entry.trim());
    if (match) env[match[1]!] = unquote(match[2]!);
  }
  return env;
}

/** `systemctl show -p Environment` separates assignments with spaces and
 * double-quotes one that holds a space.
 */
function words(line: string): string[] {
  return line.trim().match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
}

function unquote(value: string): string {
  return value.replace(/"([^"]*)"/g, '$1').replace(/^\$'(.*)'$/s, '$1');
}

/** A stable code only; raw CLI output is never reported. */
function sessionFailure(output: string): string {
  if (/missing or out of date/.test(output)) return 'AGENT_PROFILE_STALE';
  if (/Required secret unavailable/.test(output))
    return 'AGENT_VAULT_UNAVAILABLE';
  return 'AGENT_SESSION_UNVERIFIED';
}

function sessionRemedy(agent: Agent): string {
  return `Run the ${agent.name} launcher on this node to inspect it: WS_AGENT_NODE=<node> bun agents/${agent.wrapper} --version. Check this node's Vault session and the shared proxy.`;
}

/** The launcher and profile code a session depends on. */
/** Digest of the agent's proxy profile as it is on this machine: the files
 * its session reads. A profile rendered again, edited or removed changes it,
 * so the session is proven again at once. Empty for a tool with no profile.
 */
export async function configurationKey(
  profiles: string,
  node: string,
  tool: string
): Promise<string> {
  try {
    const selection = select(node, tool, 'proxy');
    const directory = join(profiles, node, tool, 'proxy');
    return await sourceKey(
      directory,
      Object.keys(render(selection)).map((name) => join(directory, name))
    );
  } catch {
    return '';
  }
}

function launcherSources(workspace: string, agent: Agent): string[] {
  const agents = join(workspace, 'agents');
  const lib = join(workspace, 'src/agents');
  return [
    ...new Set([join(agents, agent.wrapper), join(agents, agent.launcher)]),
    join(agents, 'managed-proxy.ts'),
    ...[
      'native-verify.ts',
      'admission.ts',
      'account-relay.ts',
      'accounts.ts',
      'commands.ts',
      'converge.ts',
      'registry.ts',
      'launch.ts',
      'render.ts',
      'secrets.ts',
      'toolchain.ts',
    ].map((name) => join(lib, name)),
  ];
}
