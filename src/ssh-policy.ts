import { record } from './config';
import type { Check } from './types';

export interface SshPrincipal {
  id: string;
  ips: string[];
  login?: string;
}

const POLICY_REMEDY = {
  action:
    'Reconcile the consumer-owned tailnet policy with its infrastructure owner: grant scoped noninteractive SSH accept access from the declared source to the declared destination account, including local port forwarding for the editor. Temporary check approvals do not satisfy this dependency. Homelab never edits cloud access policy. Rerun converge and check --workers after reconciliation.',
};

/** Evaluate the destination daemon’s effective policy, not a cached login.
 * Expiring rules are intentionally excluded: they can hide a check rule.
 * Unknown or incomplete documents never establish unattended access.
 */
export function sshPolicyCheck(
  map: unknown,
  source: SshPrincipal,
  user: string
): Check {
  const id = 'ssh:policy';
  const policy = record(map) ? map['SSHPolicy'] : null;
  const rules = record(policy) ? policy['rules'] : null;
  let summary = 'SSH_POLICY_UNVERIFIED';
  if (Array.isArray(rules) && source.id && source.ips.length && user) {
    summary = 'SSH_POLICY_DENIED';
    for (const rule of rules) {
      if (!record(rule)) {
        summary = 'SSH_POLICY_UNVERIFIED';
        break;
      }
      if (rule['ruleExpires']) continue;
      const principals = rule['principals'];
      if (!Array.isArray(principals)) {
        summary = 'SSH_POLICY_UNVERIFIED';
        break;
      }
      if (!principals.some((value) => principalMatches(value, source)))
        continue;
      const users = rule['sshUsers'];
      const action = rule['action'];
      // Reject rules may omit the user map and apply to every account.
      if (record(action) && action['reject'] === true && !users) break;
      if (!record(users)) continue;
      const mapped = users[user] ?? users['*'];
      if (typeof mapped !== 'string' || !mapped) continue;
      if (mapped !== '=' && mapped !== user) {
        summary = 'SSH_POLICY_ACCOUNT_MISMATCH';
        break;
      }
      if (!record(action) || action['reject'] === true) break;
      if (action['holdAndDelegate']) {
        summary = 'TAILSCALE_INTERACTIVE_AUTHORIZATION_REQUIRED';
        break;
      }
      if (action['accept'] !== true) break;
      if (action['allowLocalPortForwarding'] !== true) {
        summary = 'SSH_POLICY_FORWARDING_DENIED';
        break;
      }
      return {
        id,
        status: 'pass',
        summary:
          'Durable scoped SSH acceptance and local forwarding verified independently of cached approvals.',
      };
    }
  }
  return { id, status: 'fail', summary, remedy: POLICY_REMEDY };
}

function principalMatches(value: unknown, source: SshPrincipal): boolean {
  if (!record(value)) return false;
  return (
    value['any'] === true ||
    value['node'] === source.id ||
    (typeof value['nodeIP'] === 'string' &&
      source.ips.includes(value['nodeIP'])) ||
    (source.login !== undefined && value['userLogin'] === source.login)
  );
}
