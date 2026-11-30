import { record } from './config';
import type { Check } from './types';

export interface SshPrincipal {
  id: string;
  ips: string[];
  login?: string;
}

const POLICY_REMEDY = {
  action:
    'Reconcile the consumer-owned tailnet policy with its infrastructure owner: grant scoped noninteractive SSH accept access from the declared source to the declared destination account, including local port forwarding for the editor. Temporary check approvals do not satisfy this dependency. If inspection is unverified, restore read-only netmap access through the existing local privilege owner; no policy success is inferred from a denied probe. Homelab never edits cloud access policy. Rerun converge and check --workers after reconciliation.',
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
  const summary = policyResult(rules, source, user);
  return summary === 'pass'
    ? {
        id,
        status: 'pass',
        summary:
          'Durable scoped SSH acceptance and local forwarding verified independently of cached approvals.',
      }
    : { id, status: 'fail', summary, remedy: POLICY_REMEDY };
}

function policyResult(
  rules: unknown,
  source: SshPrincipal,
  user: string
): string {
  if (!Array.isArray(rules) || !source.id || !source.ips.length || !user)
    return 'SSH_POLICY_UNVERIFIED';
  for (const rule of rules) {
    const result = ruleResult(rule, source, user);
    if (result !== 'ignore') return result;
  }
  return 'SSH_POLICY_DENIED';
}

function ruleResult(rule: unknown, source: SshPrincipal, user: string): string {
  if (!record(rule)) return 'SSH_POLICY_UNVERIFIED';
  if (rule['ruleExpires']) return 'ignore';
  const principals = rule['principals'];
  if (!Array.isArray(principals)) return 'SSH_POLICY_UNVERIFIED';
  if (!principals.some((value) => principalMatches(value, source)))
    return 'ignore';
  const users = rule['sshUsers'];
  const action = rule['action'];
  if (record(action) && action['reject'] === true && !users)
    return 'SSH_POLICY_DENIED';
  return userResult(users, action, user);
}

function userResult(users: unknown, action: unknown, user: string): string {
  if (!record(users)) return 'ignore';
  const mapped = users[user] ?? users['*'];
  if (typeof mapped !== 'string' || !mapped) return 'ignore';
  if (mapped !== '=' && mapped !== user) return 'SSH_POLICY_ACCOUNT_MISMATCH';
  if (!record(action) || action['reject'] === true) return 'SSH_POLICY_DENIED';
  if (action['holdAndDelegate'])
    return 'TAILSCALE_INTERACTIVE_AUTHORIZATION_REQUIRED';
  if (action['accept'] !== true) return 'SSH_POLICY_DENIED';
  if (action['allowLocalPortForwarding'] !== true)
    return 'SSH_POLICY_FORWARDING_DENIED';
  return 'pass';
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
