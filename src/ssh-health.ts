import { fleet } from './fleet-config';
import { record } from './config';
import { sshArgs, sshFailure } from './ssh';
import { sshPolicyCheck, type SshPrincipal } from './ssh-policy';
import type { Check, FleetNode, Runner } from './types';
import type { MachineDefinition } from './definition';

type Network = NonNullable<MachineDefinition['network']>;

function document(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return record(value) ? value : null;
  } catch {
    return null;
  }
}

function principal(
  status: Record<string, unknown>,
  node: Record<string, unknown>
): SshPrincipal | null {
  const id = node['ID'];
  const ips = node['TailscaleIPs'];
  if (
    typeof id !== 'string' ||
    !Array.isArray(ips) ||
    !ips.length ||
    !ips.every((ip) => typeof ip === 'string')
  )
    return null;
  const users = status['User'];
  const user = record(users) ? users[String(node['UserID'])] : null;
  const login = record(user) ? user['LoginName'] : null;
  return { id, ips, ...(typeof login === 'string' ? { login } : {}) };
}

const normalized = (name: unknown): string =>
  String(name).replace(/\.$/, '').toLowerCase();

function authenticated(
  status: Record<string, unknown> | null
): status is Record<string, unknown> {
  if (
    !status ||
    status['BackendState'] !== 'Running' ||
    !record(status['Self'])
  )
    return false;
  if (Array.isArray(status['Health']) && status['Health'].length) return false;
  const expires = status['Self']['KeyExpiry'];
  // Tagged identities can omit expiry or use the Go zero time.
  if (typeof expires === 'string' && !expires.startsWith('0001-')) {
    if (!(Date.parse(expires) > Date.now())) return false;
  }
  return (
    normalized(status['Self']['DNSName']) ===
    normalized(fleet.manager.network.tailscaleName)
  );
}

async function clientContext(network: Network, run: Runner) {
  const local = await run(['tailscale', 'status', '--json'], {
    timeoutMs: 15_000,
  });
  const status = local.ok ? document(local.stdout) : null;
  if (!authenticated(status)) return null;
  const self = status['Self'];
  const peers = status['Peer'];
  if (!record(self) || !record(peers)) return null;
  const peer = Object.values(peers).find(
    (value) =>
      record(value) &&
      normalized(value['DNSName']) === normalized(network.tailscaleName)
  );
  if (!record(peer)) return null;
  const source = principal(status, self);
  const reverse = principal(status, peer);
  return source && reverse ? { source, reverse } : null;
}

function correctConfiguration(
  text: string,
  network: Network,
  ips: string[]
): boolean {
  const configuration = new Map(
    text.split('\n').map((line) => {
      const [key, ...value] = line.trim().split(/\s+/);
      return [key, value.join(' ')];
    })
  );
  const host = normalized(configuration.get('hostname'));
  return (
    (host === normalized(network.tailscaleName) || ips.includes(host)) &&
    configuration.get('user') === network.user &&
    configuration.get('port') === '22' &&
    ['none', undefined].includes(configuration.get('proxyjump')) &&
    ['none', undefined].includes(configuration.get('proxycommand'))
  );
}

async function configurationCheck(
  remote: string[],
  network: Network,
  ips: string[],
  run: Runner
): Promise<Check> {
  const result = await run([...remote.slice(0, -1), '-G', remote.at(-1)!], {
    timeoutMs: 10_000,
  });
  const valid = result.ok && correctConfiguration(result.stdout, network, ips);
  return {
    id: 'ssh:configuration',
    status: valid ? 'pass' : 'fail',
    summary: valid
      ? 'Effective SSH destination, account and native port match the declaration without a jump host.'
      : 'SSH_CONFIGURATION_MISMATCH',
    remedy: {
      action:
        'Reconcile the consumer-owned SSH alias with the declared tailnet destination, account and native SSH port 22. Remove unexpected proxy routing. Homelab does not rewrite personal SSH configuration or relax host trust.',
    },
  };
}

async function serviceCheck(remote: string[], run: Runner): Promise<Check> {
  const prefs = await run([...remote, 'sudo -n tailscale debug prefs'], {
    timeoutMs: 15_000,
  });
  const settings = prefs.ok ? document(prefs.stdout) : null;
  const enabled = settings?.['RunSSH'] === true;
  return {
    id: 'ssh:service',
    status: enabled ? 'pass' : 'fail',
    summary: enabled
      ? 'Native SSH is enabled on the destination daemon.'
      : 'SSH_SERVICE_UNVERIFIED',
    remedy: {
      action:
        'Run converge to reconcile the declared native SSH preference and enabled daemon. If SSH is unavailable, use the consumer-owned console or verified alternate transport; no remote repair is possible over a disconnected route.',
    },
  };
}

async function policyChecks(
  remote: string[],
  network: Network,
  context: { source: SshPrincipal; reverse: SshPrincipal },
  run: Runner
): Promise<Check[]> {
  const map = await run([...remote, 'sudo -n tailscale debug netmap'], {
    timeoutMs: 15_000,
  });
  const forward = sshPolicyCheck(
    map.ok ? document(map.stdout) : null,
    context.source,
    network.user
  );
  const localMap = await run(['tailscale', 'debug', 'netmap'], {
    timeoutMs: 15_000,
  });
  const reverse = sshPolicyCheck(
    localMap.ok ? document(localMap.stdout) : null,
    context.reverse,
    fleet.manager.network.user
  );
  return [forward, { ...reverse, id: 'ssh:policy-return' }];
}

const HTTP_STATUS = /^HTTP\/1\.[01] \d{3}[^\r\n]*\r?\n/;

async function forwardingChecks(
  remote: string[],
  network: Network,
  run: Runner
): Promise<Check[]> {
  // Exercise the editor's direct-tcpip channel against the declared loopback
  // endpoint. No listening port, persistent tunnel or server is made.
  const result = await run(
    [
      ...remote.slice(0, -1),
      '-W',
      `127.0.0.1:${network.t3Port}`,
      remote.at(-1)!,
    ],
    {
      input: 'HEAD / HTTP/1.0\r\nHost: localhost\r\n\r\n',
      timeoutMs: 15_000,
      stopWhen: (output) => HTTP_STATUS.test(output),
    }
  );
  const forwarded =
    (result.ok || result.reason === 'stopped') &&
    HTTP_STATUS.test(result.stdout);
  const checks: Check[] = [
    {
      id: 'ssh:forwarding',
      status: forwarded ? 'pass' : 'fail',
      summary: forwarded
        ? 'A fresh strict SSH direct-tcpip channel reached the declared editor endpoint.'
        : 'SSH_FORWARDING_UNVERIFIED',
      ...(!forwarded
        ? {
            remedy: {
              action:
                'Verify the declared T3 loopback service and scoped local forwarding permission. Reconcile owned services with converge and cloud authorization with the consumer infrastructure owner, then rerun check --workers. No public port or relaxed host trust is needed.',
            },
          }
        : {}),
    },
  ];
  if (!forwarded && !result.ok) checks.push(sshFailure(result));
  return checks;
}

/** Manager-originated evidence. Only declared native SSH fleets opt in.
 * No returned check contains daemon output, identities or authorization URLs.
 * Runs after adoption, on scheduled converge and on health/notify.
 */
export async function sshConnectivity(
  node: FleetNode,
  run: Runner
): Promise<Check[]> {
  if (!fleet.nativeSsh) return [];
  const network = fleet.workers.find((entry) => entry.id === node.id)?.network;
  const context = network ? await clientContext(network, run) : null;
  const id = 'ssh:client';
  if (!context || !network)
    return [
      {
        id,
        status: 'fail',
        summary: 'SSH_CLIENT_IDENTITY_UNVERIFIED',
        remedy: {
          action:
            'Run this check on the declared manager with a running, authenticated Tailscale daemon. Restore its identity through the existing network repair or converge. A worker checking itself cannot verify manager connectivity.',
        },
      },
    ];
  const remote = sshArgs(node);
  const checks: Check[] = [
    {
      id,
      status: 'pass',
      summary: 'SSH probes originate on the declared authenticated manager.',
    },
  ];
  const configuration = await configurationCheck(
    remote,
    network,
    context.reverse.ips,
    run
  );
  checks.push(configuration);
  if (configuration.status !== 'pass') return checks;
  checks.push(await serviceCheck(remote, run));
  checks.push(...(await policyChecks(remote, network, context, run)));
  checks.push(...(await forwardingChecks(remote, network, run)));
  return checks;
}
