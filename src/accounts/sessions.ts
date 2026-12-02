import { readFile } from 'node:fs/promises';
import type { Account } from '../agents/accounts';
import type { Check } from '../types';

/** The tools T3 offers once per proxy account, by T3 driver. */
const DRIVERS: Record<string, string> = {
  claudeAgent: 'claude',
  codex: 'codex',
};

/** One per-account instance a node offers: its tool and account. */
export interface Instance {
  tool: string;
  account: string;
}

/** The per-account instances this node's T3 settings offer, read from the
 * account each one pins (WS_AGENT_ACCOUNT). An unreadable file offers none.
 */
export async function exposedInstances(settings: string): Promise<Instance[]> {
  try {
    const parsed = JSON.parse(await readFile(settings, 'utf8')) as {
      providerInstances?: Record<
        string,
        {
          driver?: unknown;
          environment?: { name?: unknown; value?: unknown }[];
        }
      >;
    };
    return Object.values(parsed.providerInstances ?? {}).flatMap((instance) => {
      const tool = DRIVERS[String(instance.driver)];
      const account = (instance.environment ?? []).find(
        (variable) => variable.name === 'WS_AGENT_ACCOUNT'
      )?.value;
      return tool && typeof account === 'string' ? [{ tool, account }] : [];
    });
  } catch {
    return [];
  }
}

/** `agent:<tool>:account-<index>:session`, one per account instance: the
 * accounts the proxy holds and any instance the node still offers. It reads
 * state and never calls a provider: a provider sees requests it did not
 * expect from one gateway, one egress address and many accounts, which is how
 * accounts get flagged. The proxy holds the account (it is on the roster, so
 * its credential file exists), which is the evidence here; whether the
 * account serves, is cooling down or needs a new login is
 * `proxy:account:<provider>`, read from the proxy's own state on the manager.
 * An instance whose account the proxy no longer holds fails. The index is the
 * account's position among its provider's, never its name.
 */
export function accountSessionChecks(
  live: Account[],
  exposed: Instance[]
): Check[] {
  const key = (instance: Instance) => `${instance.tool}\0${instance.account}`;
  const held = new Set(
    live.map((account) => key({ tool: account.tool, account: account.email }))
  );
  const index = (account: Account) =>
    live
      .filter((other) => other.tool === account.tool)
      .findIndex((other) => other.email === account.email) + 1;
  const checks: Check[] = live.map((account) => ({
    id: `agent:${account.tool}:account-${index(account)}:session`,
    status: 'pass',
    summary: `${account.tool} account ${index(account)} is held by the proxy. No request was made to its provider; proxy:account:${account.tool} reports its state.`,
  }));
  const byTool = new Map<string, number>();
  for (const instance of exposed.filter((entry) => !held.has(key(entry)))) {
    const count = (byTool.get(instance.tool) ?? 0) + 1;
    byTool.set(instance.tool, count);
    checks.push({
      id: `agent:${instance.tool}:removed-${count}:session`,
      status: 'fail',
      summary: `AGENT_ACCOUNT_REMOVED: this node still offers a ${instance.tool} instance for an account the proxy no longer holds.`,
      remedy: {
        action: 'Propagate the accounts to every node.',
        command: 'homelab converge --only accounts',
      },
    });
  }
  return checks;
}
