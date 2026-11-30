import { fleet } from './fleet-config';
import { record } from './config';
import { sshArgs, sshFailure } from './ssh';
import { sshPolicyCheck, type SshPrincipal } from './ssh-policy';
import type { Check, FleetNode, Runner } from './types';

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

/** Manager-originated evidence. Only declared native SSH fleets opt in.
 * Nothing returned contains daemon output, identities or authorization URLs.
 * The same checks run after adoption, on scheduled converge and on health.
 */
export async function sshConnectivity(
  node: FleetNode,
  run: Runner
): Promise<Check[]> {
  if (!fleet.nativeSsh) return [];
  const worker = fleet.workers.find((entry) => entry.id === node.id);
  const network = worker?.network;
  const id = 'ssh:client';
  const fail: Check = {
    id,
    status: 'fail',
    summary: 'SSH_CLIENT_IDENTITY_UNVERIFIED',
    remedy: {
      action:
        'Run this check on the declared manager with a running, authenticated Tailscale daemon. Restore its identity through the existing network repair or converge. A worker checking itself cannot verify manager connectivity.',
    },
  };
  if (!network) return [fail];
  const local = await run(['tailscale', 'status', '--json'], {
    timeoutMs: 15_000,
  });
  const status = local.ok ? document(local.stdout) : null;
  const self = status?.['Self'];
  if (
    !status ||
    status['BackendState'] !== 'Running' ||
    !record(self) ||
    String(self['DNSName']).replace(/\.$/, '').toLowerCase() !==
      fleet.manager.network.tailscaleName.replace(/\.$/, '').toLowerCase() ||
    (Array.isArray(status['Health']) && status['Health'].length)
  )
    return [fail];
  const source = principal(status, self);
  const peers = status['Peer'];
  const peer = record(peers)
    ? Object.values(peers).find(
        (value) =>
          record(value) &&
          String(value['DNSName']).replace(/\.$/, '').toLowerCase() ===
            network.tailscaleName.replace(/\.$/, '').toLowerCase()
      )
    : null;
  const reverse = record(peer) ? principal(status, peer) : null;
  if (!source || !reverse) return [fail];
  const checks: Check[] = [
    {
      id,
      status: 'pass',
      summary: 'SSH probes originate on the declared authenticated manager.',
    },
  ];
  const remote = sshArgs(node);
  const configured = await run([...remote.slice(0, -1), '-G', remote.at(-1)!], {
    timeoutMs: 10_000,
  });
  const configuration = new Map(
    configured.stdout.split('\n').map((line) => {
      const [key, ...value] = line.trim().split(/\s+/);
      return [key, value.join(' ')];
    })
  );
  const host = configuration.get('hostname')?.replace(/\.$/, '').toLowerCase();
  const configuredCorrectly =
    configured.ok &&
    (host === network.tailscaleName.replace(/\.$/, '').toLowerCase() ||
      reverse.ips.includes(host ?? '')) &&
    configuration.get('user') === network.user &&
    configuration.get('port') === '22' &&
    ['none', undefined].includes(configuration.get('proxyjump')) &&
    ['none', undefined].includes(configuration.get('proxycommand'));
  checks.push({
    id: 'ssh:configuration',
    status: configuredCorrectly ? 'pass' : 'fail',
    summary: configuredCorrectly
      ? 'Effective SSH destination, account and native port match the declaration without a jump host.'
      : 'SSH_CONFIGURATION_MISMATCH',
    remedy: {
      action:
        'Reconcile the consumer-owned SSH alias with the declared tailnet destination, account and native SSH port 22. Remove unexpected proxy routing. Homelab does not rewrite personal SSH configuration or relax host trust.',
    },
  });
  if (!configuredCorrectly) return checks;
  const prefs = await run([...remote, 'sudo -n tailscale debug prefs'], {
    timeoutMs: 15_000,
  });
  const settings = prefs.ok ? document(prefs.stdout) : null;
  checks.push({
    id: 'ssh:service',
    status: settings?.['RunSSH'] === true ? 'pass' : 'fail',
    summary:
      settings?.['RunSSH'] === true
        ? 'Native SSH is enabled on the destination daemon.'
        : 'SSH_SERVICE_UNVERIFIED',
    remedy: {
      action:
        'Run converge to reconcile the declared native SSH preference and enabled daemon. If SSH is unavailable, use the consumer-owned console or verified alternate transport; no remote repair is possible over a disconnected route.',
    },
  });
  const map = await run([...remote, 'sudo -n tailscale debug netmap'], {
    timeoutMs: 15_000,
  });
  checks.push(
    sshPolicyCheck(map.ok ? document(map.stdout) : null, source, network.user)
  );
  const localMap = await run(['tailscale', 'debug', 'netmap'], {
    timeoutMs: 15_000,
  });
  const reversePolicy = sshPolicyCheck(
    localMap.ok ? document(localMap.stdout) : null,
    reverse,
    fleet.manager.network.user
  );
  checks.push({ ...reversePolicy, id: 'ssh:policy-return' });
  // -W exercises the editor's direct-tcpip channel against the declared T3
  // loopback endpoint. No listening port, persistent tunnel or server is made.
  const forward = await run(
    [
      ...remote.slice(0, -1),
      '-W',
      `127.0.0.1:${network.t3Port}`,
      remote.at(-1)!,
    ],
    {
      input: 'HEAD / HTTP/1.0\r\nHost: localhost\r\n\r\n',
      timeoutMs: 15_000,
      stopWhen: (output) => /^HTTP\/1\.[01] \d{3}[^\r\n]*\r?\n/.test(output),
    }
  );
  const forwarded =
    (forward.ok || forward.reason === 'stopped') &&
    /^HTTP\/1\.[01] \d{3}[^\r\n]*\r?\n/.test(forward.stdout);
  checks.push({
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
  });
  if (!forwarded && !forward.ok) checks.push(sshFailure(forward));
  return checks;
}
