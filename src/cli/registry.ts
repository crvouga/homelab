import { SOURCE_OPERATIONS } from './source-operations';
import type { CommandSpec } from './contracts';
import { searchCommands } from './search';

type Entry = [
  id: string,
  title: string,
  description: string,
  keywords: string[],
  mutation?: boolean,
];

function group(name: string, entries: Entry[]): CommandSpec[] {
  return entries.map(([id, title, description, keywords, mutation]) => ({
    id,
    title,
    description,
    group: name,
    keywords,
    args: id.split(' '),
    examples: [`homelab ${id} --json`],
    mutation: mutation === true,
  }));
}

/** One flat command surface shared by help, the palette and agents. */
export const COMMANDS: CommandSpec[] = [
  ...group('Fleet', [
    [
      'check',
      'Check this computer and registered nodes',
      'Read-only SSH, authentication, T3, VS Code and dependency checks for this manager and every roster node. --tailnet covers every visible Tailscale computer; --workers audits the canonical worker fleet.',
      ['health', 'doctor', 'ssh', 'auth', 'github', 'vscode', 't3', 'diagnose'],
    ],
    [
      'check --local',
      'Check this computer only',
      'Diagnose this process context without a roster or remote connections.',
      ['local', 'manager', 'health'],
    ],
    [
      'check --tailnet',
      'Check all Tailscale computers',
      'Discover every visible non-mobile Tailscale computer, then test reachability, pinned tools, configuration and service logins. Offline, unregistered and unverified computers fail coverage.',
      ['tailscale', 'tailnet', 'all', 'versions', 'login'],
    ],
    [
      'check --workers',
      'Check the canonical worker fleet',
      'Read-only canonical worker readiness, dependencies, services and authentication; lists every remaining gap.',
      ['workers', 'readiness', 'health', 'canonical'],
    ],
    [
      'notify',
      'Notify when a worker becomes unhealthy or recovers',
      'Runs check --workers, compares it with the previous run kept in the bucket and notifies the targets fleet.json names under "notify" on a change only. Stores a heartbeat for an off-machine check. --test sends one test notification.',
      ['notify', 'alert', 'webhook', 'ntfy', 'heartbeat', 'watch', 'monitor'],
      true,
    ],
    [
      'tailnet',
      'Discover Tailscale computers',
      'List all computers visible to this Tailscale account, including offline devices. Excludes iOS, Android and tvOS; never writes a roster.',
      ['tailscale', 'tailnet', 'computers', 'machines'],
    ],
    [
      'converge',
      'Synchronize the enrolled Ubuntu fleet',
      'Manager push to all enrolled Ubuntu nodes at one approved revision over verified SSH: the commit the homelab package was published from, with the fleet.json of the project it is run from. Interactive confirmation or --apply --yes. Readiness is verified separately.',
      ['ubuntu', 'enrollment', 'converge', 'sync'],
      true,
    ],
    [
      'state',
      'Check the fleet state and its bucket',
      'Read-only: where the fleet configuration, the roster and the approved revision are kept on this manager, and whether the bucket holds the same version. --example prints a fleet.json to start a project from; --export prints the configuration converge last applied; --import PATH stores one.',
      ['state', 'bucket', 's3', 'backup', 'litestream', 'configuration'],
    ],
    [
      'state --init',
      'Connect the bucket and restore or seed the fleet state',
      'Restore the fleet state from the bucket fleet.json names under "state" (or the one given with --bucket/--endpoint or --directory), or seed an empty bucket from this machine, and save the bucket and its credentials on this machine for runs it starts by itself. Credentials come from the environment or a terminal prompt.',
      ['state', 'bucket', 's3', 'setup', 'restore', 'new manager'],
      true,
    ],
    [
      'state --push',
      'Upload fleet state changes to the bucket',
      'Upload changes this manager made while the bucket was unreachable. Refuses when the bucket has changed since.',
      ['state', 'bucket', 'upload', 'replicate'],
      true,
    ],
    [
      'state --restore',
      'Replace the local fleet state with the bucket’s',
      'Discard this manager’s copy of the fleet state and download the bucket’s version. Needs --yes when this machine has changes the bucket does not hold. --timestamp TIME --yes restores the version the bucket held then and uploads it again: the remedy for a corrupt replica.',
      ['state', 'bucket', 'restore', 'recover', 'disposable'],
      true,
    ],
    [
      'history',
      'Report how reliably converge runs',
      'Read-only: success rate, mean duration, the most frequent failing check IDs and how long each machine was not ready, from the history of converge runs kept in the fleet state. --since 30d (default), 12h or 90m.',
      ['history', 'reliability', 'report', 'failures', 'sync'],
    ],
    [
      'recover --dry-run',
      'Check that a replacement manager can be restored',
      'Read-only: verifies every prerequisite of a manager restore (fleet.json, the bucket and the state in it, the local host name, Git, Tailscale, the container engine) and lists what would be restored, in order. docs/manager-recovery.md is the runbook.',
      ['manager', 'restore', 'replace', 'lost', 'recovery', 'runbook'],
    ],
    [
      'recover',
      'Restore a replacement manager from the bucket',
      'Runs the same checks, then takes the fleet state from the bucket. converge rebuilds the rest.',
      ['manager', 'restore', 'replace', 'lost', 'recovery'],
      true,
    ],
    [
      'check-config',
      'Validate the fleet configuration',
      'Read-only: judge fleet.json without contacting anything. An invalid file names the first rule it breaks as {code, path, expected, actual}. --ansible also renders the Ansible inventory and syntax-checks every playbook with the pinned Ansible.',
      ['validate', 'lint', 'schema', 'fleet.json', 'configuration', 'ansible'],
    ],
    [
      'measure',
      'Measure a worker and compare it with a fresh build',
      'Read-only over verified SSH: every installed package, the active mise tools and the state of each always-on service, with a digest that is the same for two workers built from the same revision. The check worker:manifest reports every difference from the declared pins and, with --reference, from a fresh build.',
      ['manifest', 'drift', 'reproducible', 'rebuild', 'packages', 'audit'],
    ],
    [
      'repair',
      'Repair tools and configuration',
      'Inspect visible Tailscale computers and preview owner-managed repairs. --apply --yes executes eligible tools/config repairs and reruns diagnostics. Logins and host trust remain explicit operator steps.',
      ['fix', 'repair', 'sync', 'setup', 'versions', 'config', 'login'],
      true,
    ],
    [
      'repair --list',
      'Explore repairs and login commands',
      'List existing tool owners, automated repairs, native per-machine login commands and shared Vault access guidance. No roster or credentials required.',
      ['fix', 'repair', 'login', 'credentials', 'vault', 'catalog'],
    ],
    [
      'workers',
      'Explore fleet nodes',
      'List and validate registered developer computers without contacting them. --onboard adds per-node setup instructions; --schema prints the roster JSON schema.',
      ['roster', 'list', 'machines', 'validate', 'schema'],
    ],
    [
      'workers --onboard',
      'Explore onboarding instructions',
      'Get per-node SSH templates, VS Code guidance, authentication steps and safe verification commands.',
      ['setup', 'guide', 'instructions', 'vscode', 'connect'],
    ],
    [
      'workers --schema',
      'Explore the fleet JSON schema',
      'Read the versioned roster schema for editors and agents.',
      ['agent', 'config', 'json', 'schema'],
    ],
    [
      'enroll',
      'Register a developer computer',
      'Preview or explicitly save an existing SSH alias, checkout path and per-machine capabilities. No SSH or cloud setup.',
      ['onboarding', 'register', 'new', 'setup', 'add'],
      true,
    ],
    [
      'check-github',
      'Verify the GitHub workflow from this machine',
      'Against the sandbox repository fleet.json declares (github.sandbox): clone, push a uniquely named branch, open a draft pull request, read its checks and comment, then close it and delete the branch whatever failed. Fails at the named step.',
      ['github', 'verify', 'pull request', 'push', 'permissions', 'workflow'],
      true,
    ],
    [
      'replace',
      'Replace a worker with a fresh machine',
      'Preview, or with --apply --yes carry out, putting a fresh machine in place of a declared worker under the same id: verify the new device on the tailnet, pin its host key (--host-key), bind the roster entry to it and issue it a Vault token of its own, revoking the old one. Then converge --node ID converges it. Running it again changes nothing.',
      ['replace', 'rebuild', 'reinstall', 'host key', 'token', 'device'],
      true,
    ],
    [
      'provision',
      'Seed a new worker that joins by itself',
      'Write cloud-init user data (or an Ubuntu autoinstall file with --autoinstall) for a declared worker to a private file: its account with the manager key, the privilege rule, a host key generated for it, the pinned Tailscale and a short-lived single-use auth key from the secrets provider (tailnet-auth-key). --apply --yes also pins that host key on the manager, so there is no trust on first use.',
      ['seed', 'cloud-init', 'autoinstall', 'new', 'bootstrap', 'provision'],
      true,
    ],
    [
      'park',
      'Park a worker that is off on purpose',
      'Record in the fleet state that a declared worker is stopped or destroyed on purpose (a rented machine nobody uses): converge and check list it as parked with the time since, never contact it or make it the canary, and it does not change the exit code. Refuses while agent turns run on it, unless --force. Runs the stop command fleet.json declares under parking.stop with the worker ID. --dry-run previews.',
      ['park', 'stop', 'pause', 'idle', 'cost', 'rented', 'shutdown'],
      true,
    ],
    [
      'resume',
      'Resume a parked worker',
      'Run the start command fleet.json declares under parking.start with the worker ID, mark the worker active in the fleet state, then run converge --node ID, which converges and verifies it. The exit code is the sync’s. --dry-run previews.',
      ['resume', 'start', 'unpark', 'wake', 'rented'],
      true,
    ],
    [
      'retire',
      'Retire a worker',
      'Preview, or with --apply --yes carry out, taking a worker out of the fleet: revoke its Vault token, forget its pinned host key, remove its roster entry and record a tombstone in the fleet state. Then remove it from fleet.json.',
      ['retire', 'remove', 'decommission', 'revoke', 'delete'],
      true,
    ],
  ]),
  ...group(
    'Services',
    Object.entries(SOURCE_OPERATIONS).map(([id, operation]) => [
      id,
      operation.title,
      `${operation.description} Inspect homelab ${id} help.`,
      operation.keywords,
      operation.mutation,
    ])
  ),
  ...group('Reference', [
    [
      'commands',
      'Explore the command catalog and agent contract',
      'Search the command index; the JSON document also carries the agent usage/safety contract, release metadata and exit codes.',
      ['search', 'help', 'llm', 'agent', 'api', 'index'],
    ],
  ]),
];

export function commandCatalog(search = '', group?: string): CommandSpec[] {
  return searchCommands(COMMANDS, search).filter(
    (command) => !group || command.group.toLowerCase() === group.toLowerCase()
  );
}
