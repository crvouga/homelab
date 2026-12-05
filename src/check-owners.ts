/** Who repairs a check: a repair recipe (`repair`), or the reason only a
 * person can (`manual`). Every check ID homelab reports matches one entry,
 * by its exact ID or by a prefix ending in `*` (`beszel:*`). The most
 * specific match wins. `login:*` is the sign-in recipe named after the rest
 * of an `auth:` check's ID.
 */
export interface CheckOwner {
  pattern: string;
  repair?: string;
  manual?: string;
}

const IDENTITY =
  'It needs a person: a sign-in, an approval or a choice only the operator can make.';
const EVIDENCE =
  'It reports how a command or a run went, not the state of a machine: repeat the command once its remedy is followed.';
const DECLARATION =
  'The fleet configuration (fleet.json) or the roster is wrong: only the operator edits them.';
const HARDWARE =
  'It is a property of the hardware, the firmware or the operating system release, which no command changes.';

const PARKING =
  'Whether a worker runs is the operator’s choice: park it with park or resume it with resume.';

export const CHECK_OWNERS: CheckOwner[] = [
  // Toolchain and workstation: automatic.
  { pattern: 'tool:*', repair: 'workspace' },
  {
    pattern: 'tool:harness-*',
    manual:
      'The external harness owner supplies the executable and the operator controls its PATH.',
  },
  { pattern: 'tool:docker-*', repair: 'docker' },
  { pattern: 'tool:github-auth*', repair: 'login:github' },
  { pattern: 'dependencies', repair: 'workspace' },
  { pattern: 'auth:toolchain', repair: 'workspace' },
  { pattern: 'workstation:*', repair: 'workstation' },
  { pattern: 'auth:*', repair: 'login:*' },
  { pattern: 'auth:vscode', manual: IDENTITY },
  { pattern: 'auth:workstation', manual: IDENTITY },
  { pattern: 't3:settings', repair: 't3' },
  { pattern: 't3:api', repair: 't3' },
  {
    pattern: 't3:mesh-*',
    manual:
      'Verify the enrolled identities and their tailnet connections, then run converge to reconcile the directed grants declared by t3.meshAccess.',
  },
  // The checks that fail when a machine breaks.
  { pattern: 'worker:service-recovery', repair: 'recovery' },
  { pattern: 'worker:capacity', repair: 'disk' },
  { pattern: 'worker:capacity:*', repair: 'disk' },
  { pattern: 'beszel:agent', repair: 'monitoring' },
  { pattern: 'beszel:service', repair: 'monitoring' },
  { pattern: 'beszel:installation', repair: 'monitoring' },
  { pattern: 'beszel:protocol', repair: 'monitoring' },
  { pattern: 'tailscale:configuration', repair: 'network' },
  { pattern: 'tailscale:online', repair: 'network' },
  { pattern: 'tailscale:reachability', repair: 'network' },
  { pattern: 'state:replica', repair: 'state' },
  { pattern: 'state:*', repair: 'state' },
  // What only a person can do.
  {
    pattern: 'beszel:*',
    manual:
      'The monitoring hub and its accounts are converged by converge on the manager; follow the remedy, then run converge.',
  },
  {
    pattern: 'tailscale:*',
    manual:
      'Signing a machine in to the tailnet and approving it is a person’s; the daemon itself is repaired by the network recipe.',
  },
  {
    pattern: 'state:bucket',
    manual:
      'The bucket and its credentials are the operator’s: name them in fleet.json and pass the credentials.',
  },
  { pattern: 'state:definition', manual: DECLARATION },
  {
    pattern: 'worker:*',
    manual:
      'Re-converge the worker with converge: it applies the whole worker policy at the approved revision.',
  },
  {
    pattern: 'worker:outbound-*',
    manual:
      'The operator manages the worker’s upstream network, DNS and default routes.',
  },
  { pattern: 'worker:power-loss-recovery', repair: 'power' },
  { pattern: 'worker:wifi-powersave', repair: 'power' },
  {
    pattern: 'worker:egress',
    manual:
      'Outbound internet routing and DNS depend on the worker’s local network interfaces and upstream gateway; raise the offending route metric, disable the dead interface, or restore upstream connectivity on the worker.',
  },
  {
    pattern: 'worker:account',
    manual:
      'converge creates the declared account over a root login; when it cannot, the account is created by the operator on the machine, or declared in fleet.json.',
  },
  {
    pattern: 'worker:reboot',
    manual:
      'A reboot ends running agent turns, so it waits for them: rerun converge --maintenance-reboot once they end, or with --force.',
  },
  {
    pattern: 'worker:tailscale-upgrade',
    manual:
      'Upgrading Tailscale can drop the SSH session, so it waits for a maintenance run: rerun converge --maintenance-reboot once the remedy is followed.',
  },
  {
    pattern: 'worker:t3-deadline-restarts',
    manual:
      'It reports a restart that already happened and ended agent turns: nothing is left to repair, the threads continue with their next message.',
  },
  {
    pattern: 'tailscale:enrolment-key',
    manual:
      'The tailnet-admin credential and the tag it may use are the operator’s, kept in the secrets provider and the control plane.',
  },
  {
    pattern: 'tailscale:key-expiry-policy',
    manual:
      'The tailnet-admin credential and the tag it may use are the operator’s, kept in the secrets provider and the control plane.',
  },
  {
    pattern: 'tailscale:device',
    manual:
      'Removing a device needs the tailnet-admin credential and a declared control plane, both the operator’s; without them a person removes it in the admin console.',
  },
  {
    pattern: 'tailscale:leftover',
    manual:
      'Whether a device tagged as a worker belongs to the fleet is the operator’s choice: declare it, or remove it from the tailnet.',
  },
  // Whether a worker runs is the operator's choice (park).
  { pattern: 'worker:idle', manual: PARKING },
  { pattern: 'worker:park*', manual: PARKING },
  { pattern: 'worker:auto-park', manual: PARKING },
  { pattern: 'worker:github-principal', manual: IDENTITY },
  { pattern: 'worker:vault-renewal', manual: IDENTITY },
  {
    pattern: 'manager:*',
    manual:
      'The manager converges itself in converge; what needs an administrator is granted once with ansible-playbook -e user=$(id -un) -K ansible/macos/manager-privilege.yml.',
  },
  { pattern: 'manager:identity', manual: DECLARATION },
  {
    pattern: 'manager:docker',
    manual:
      'Docker Desktop is installed and updated by a person; no playbook installs it.',
  },
  { pattern: 'macos:*', manual: HARDWARE },
  { pattern: 'ubuntu:release', manual: HARDWARE },
  {
    pattern: 'ubuntu:*',
    manual:
      'Re-converge the worker with converge: it applies the Ubuntu baseline.',
  },
  { pattern: 'platform:*', manual: HARDWARE },
  {
    pattern: 'ssh:service',
    manual:
      'Run converge: it reconciles the declared native SSH preference and daemon. An unreachable machine needs its consumer-owned console or a verified alternate route.',
  },
  {
    pattern: 'ssh:policy',
    manual:
      'The consumer infrastructure owner reconciles scoped noninteractive tailnet SSH authorization; homelab verifies it and never broadens access.',
  },
  {
    pattern: 'ssh:policy-return',
    manual:
      'The consumer infrastructure owner reconciles scoped noninteractive tailnet SSH authorization; homelab verifies it and never broadens access.',
  },
  {
    pattern: 'ssh:*',
    manual:
      'SSH trust (host keys, keys in the agent, the alias) is set up by a person once per machine; homelab never accepts a host key for you.',
  },
  { pattern: 'login:*', manual: IDENTITY },
  {
    pattern: 't3:desktop-installed',
    manual:
      'Run converge to install the verified desktop and switch a running manager desktop to that release.',
  },
  {
    pattern: 't3:private-https',
    manual:
      'Check the worker’s private Serve route and listener, then run converge to reconcile fleet policy.',
  },
  {
    pattern: 't3:connect-https',
    manual:
      'Check the declared t3ConnectOrigin and restore the existing managed link in T3 Code.',
  },
  {
    pattern: 't3:*',
    manual:
      'Approve first T3 pairing in interactive converge or with t3.pairOnEnrollment; a replaced worker is paired by replace or the next converge, and converge applies the rest.',
  },
  {
    pattern: 'orca:*',
    manual:
      'Orca is installed and started by a person. converge reads orca host list and names an SSH target that is missing; the person adds it under Settings → SSH. Orca has no command that adds one.',
  },
  {
    pattern: 'paradev:*',
    manual:
      'Paradev is installed and signed in by a person (paradev auth login, or SUPERSET_API_KEY). converge starts the host and runs paradev hosts add so every machine holds every other machine. On Linux, lingering (loginctl enable-linger) is the person’s.',
  },
  {
    pattern: 'super:*',
    manual:
      'super.engineering is installed, started and updated by a person on the manager, and reaches a worker with the manager’s own SSH configuration; converge creates each worker’s workspace once the app answers.',
  },
  { pattern: 'vscode:*', manual: IDENTITY },
  {
    pattern: 'git:*',
    manual:
      'Uncommitted or unpushed work belongs to a person; homelab never resets a checkout.',
  },
  {
    pattern: 'git:configuration',
    manual:
      'converge writes the Git identity and credential helper with ansible/github/git.yml; run it from the manager.',
  },
  {
    pattern: 'github:*',
    manual:
      'converge signs every node in to GitHub from the stored github-token (a worker retries every ten minutes); a token that is missing, expired or short of a scope or organisation needs a person to issue a new one.',
  },
  {
    pattern: 'github:git-credential',
    manual:
      'converge writes the GitHub credential helper with ansible/github/git.yml when the git block is declared; run it from the manager.',
  },
  { pattern: 'github:rate-limit', manual: EVIDENCE },
  { pattern: 'github:workflow', manual: EVIDENCE },
  { pattern: 'fleet:*', manual: DECLARATION },
  { pattern: 'definition:*', manual: DECLARATION },
  { pattern: 'enrollment:*', manual: DECLARATION },
  { pattern: 'notify:*', manual: DECLARATION },
  {
    pattern: 'proxy:*',
    manual:
      'The CLI proxy is installed with homelab proxy install and its accounts are signed in by a person.',
  },
  { pattern: 'configuration:*', manual: EVIDENCE },
  { pattern: 'source:*', manual: EVIDENCE },
  { pattern: 'bootstrap:*', manual: EVIDENCE },
  { pattern: 'rollout:*', manual: EVIDENCE },
  { pattern: 'repair:*', manual: EVIDENCE },
  // A roster computer's checkout compared with the manager's.
  {
    pattern: 'revision',
    manual:
      'The checkout of that computer differs from the manager’s: reconcile its branch, or converge it with converge; homelab never resets a working tree.',
  },
  {
    pattern: 'sync:*',
    manual:
      'The checkout of that computer differs from the manager’s: reconcile its lockfiles and pins, or converge it with converge; homelab never resets a working tree.',
  },
  {
    pattern: 'restore:*',
    manual:
      'recover rebuilds a replacement manager from the bucket; what it needs first (the project’s fleet.json, the bucket’s credentials, Git, Docker Desktop, a tailnet sign-in) is the operator’s: follow the remedy, then run recover again.',
  },
  {
    pattern: 'watch:*',
    manual:
      'The heartbeat is kept in the bucket fleet.json names: name it, or restore access to it, then run notify again.',
  },
  {
    pattern: 'deployment:*',
    manual:
      'Deployments are published to the fleet bucket by converge on the manager; verify the bucket and credentials, then rerun converge.',
  },
  {
    pattern: 'worker:pull-sync',
    manual:
      'Workers pull the published deployment from the bucket on a timer (homelab-worker-pull.timer). Inspect journalctl -u homelab-worker-pull on the worker; it retries automatically on its next tick.',
  },
];

const matches = (pattern: string, id: string): boolean =>
  pattern.endsWith('*') ? id.startsWith(pattern.slice(0, -1)) : id === pattern;

/** The entry that owns a check, or null for an ID nobody registered. */
export function checkOwner(id: string): CheckOwner | null {
  return (
    CHECK_OWNERS.filter((owner) => matches(owner.pattern, id)).sort(
      (a, b) => b.pattern.length - a.pattern.length
    )[0] ?? null
  );
}
