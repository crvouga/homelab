import { record } from '../config';
import policy from '../../ansible/ubuntu/policy.json';
import { join } from 'node:path';
import type { Standing } from '../state/sync';
import type { Runner } from '../types';
import { featureRemovals, workerFeatures } from '../worker-features';

/** A tool whose pin changes between the applied and the selected revision. */
export interface ToolChange {
  tool: string;
  from: string | null;
  to: string | null;
}

/** Something a sync restarts, and whether that ends work in progress. */
export interface Restart {
  service: string;
  reason: string;
  /** The sync itself ends them, at once. */
  endsRunningTurns: boolean;
  /** A restart that waits for running turns is applied this many hours
   * after it was first deferred, although turns run: they end then. */
  deadlineHours?: number;
}

/** What `converge --dry-run` says a sync would change. It is read from
 * Git (the two revisions' tool pins and the files between them) and the
 * fleet state; nothing on a machine is changed to find it out.
 */
export interface SyncPlan {
  /** How the fleet state stood with the bucket when the plan was made. */
  state: Standing;
  revision: { from: string | null; to: string };
  /** False when the applied revision could not be read: the changes are
   * then unknown, not absent.
   */
  known: boolean;
  tools: ToolChange[];
  restarts: Restart[];
  nodes: { node: string; from: string | null; to: string; changes: boolean }[];
  /** What a sync removes from a worker because the fleet configuration
   * turned one of its features off since it was last applied. */
  desktopPreferences?: boolean;
  screenSharing?: { node: string; port: number }[];
  removals: { node: string; removes: string[] }[];
}

/** The coding agents' CLIs: a new version is used by the next session, and a
 * running one keeps the binary it started with.
 */
const AGENT_TOOLS = [
  'claude',
  'codex',
  'gemini',
  'copilot',
  'aqua:anomalyco/opencode',
  'http:grok',
  'http:antigravity',
  'http:cursor-agent',
];

function section(text: string, name: string): string {
  const start = text.search(new RegExp(`^\\[${name}\\]\\s*$`, 'm'));
  if (start < 0) return '';
  const rest = text.slice(start).split('\n').slice(1);
  const end = rest.findIndex((line) => /^\[/.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n');
}

/** The exact pins under [tools], and T3's under [vars]. */
export function pins(miseToml: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const line of section(miseToml, 'tools').split('\n')) {
    const match =
      /^\s*"?([A-Za-z0-9@:/._-]+)"?\s*=\s*(?:"([^"]+)"|\{.*?\bversion\s*=\s*"([^"]+)")/.exec(
        line
      );
    if (match) found.set(match[1]!, (match[2] ?? match[3])!);
  }
  const t3 = /^\s*t3_version\s*=\s*"([^"]+)"/m.exec(section(miseToml, 'vars'));
  if (t3) found.set('t3', t3[1]!);
  return found;
}

export function toolChanges(
  before: Map<string, string>,
  after: Map<string, string>
): ToolChange[] {
  const names = [...new Set([...before.keys(), ...after.keys()])].sort();
  return names
    .filter((tool) => before.get(tool) !== after.get(tool))
    .map((tool) => ({
      tool,
      from: before.get(tool) ?? null,
      to: after.get(tool) ?? null,
    }));
}

export function restarts(
  tools: ToolChange[],
  files: string[],
  restartBusy = true
): Restart[] {
  const found: Restart[] = [];
  const when = restartBusy
    ? 'at once, ending running agent turns.'
    : `when idle, or after the ${policy.t3RestartMaxDeferralHours} hour recovery deadline.`;
  const deferred = restartBusy
    ? {}
    : { deadlineHours: policy.t3RestartMaxDeferralHours };
  if (tools.some((change) => change.tool === 't3'))
    found.push({
      service: 't3',
      reason: `T3 is upgraded on every worker and restarted ${when}`,
      endsRunningTurns: restartBusy,
      ...deferred,
    });
  else if (
    files.some((file) =>
      /^(agents\/|ansible\/ubuntu\/(t3-policy\.yml|t3\/))/.test(file)
    )
  )
    found.push({
      service: 't3',
      reason: `The managed T3 policy may change: a T3 that has not loaded it is restarted ${when}`,
      endsRunningTurns: restartBusy,
      ...deferred,
    });
  const agents = tools.filter((change) => AGENT_TOOLS.includes(change.tool));
  if (agents.length)
    found.push({
      service: 'agent-clis',
      reason: `New sessions use the new ${agents.map((change) => change.tool).join(', ')}; running turns keep the version they started with.`,
      endsRunningTurns: false,
    });
  return found;
}

async function read(
  run: Runner,
  cwd: string,
  args: string[]
): Promise<string | null> {
  const result = await run(['git', ...args], { cwd, timeoutMs: 20_000 });
  return result.ok ? result.stdout : null;
}

/** Read-only: the plan of a sync from `from` (the revision the fleet last
 * applied) to `to`. Git objects come from the checkout this runs in or the
 * manager's cache of the source repository; nothing is fetched.
 */
export async function syncPlan(
  input: {
    from: string | null;
    to: string;
    state: Standing;
    nodes: string[];
    sources: string[];
    desktopPreferences?: boolean;
    restartBusy?: boolean;
    /** The fleet configuration last applied (from the fleet state), when
     * there is one, and the one this sync applies. */
    definitions?: { applied: unknown; selected: unknown };
  },
  run: Runner
): Promise<SyncPlan> {
  let changes: { tools: ToolChange[]; files: string[] } | null =
    input.from === input.to ? { tools: [], files: [] } : null;
  for (const cwd of input.from && !changes ? input.sources : []) {
    const before = await read(run, cwd, ['show', `${input.from}:mise.toml`]);
    const after = await read(run, cwd, ['show', `${input.to}:mise.toml`]);
    const files = await read(run, cwd, [
      'diff',
      '--name-only',
      input.from!,
      input.to,
    ]);
    if (before === null || after === null || files === null) continue;
    changes = {
      tools: toolChanges(pins(before), pins(after)),
      files: files.split('\n').filter(Boolean),
    };
    break;
  }
  const differs = input.from !== input.to;
  return {
    state: input.state,
    revision: { from: input.from, to: input.to },
    known: changes !== null,
    tools: changes?.tools ?? [],
    restarts: changes
      ? restarts(changes.tools, changes.files, input.restartBusy)
      : [],
    nodes: input.nodes.map((node) => ({
      node,
      from: input.from,
      to: input.to,
      changes: differs,
    })),
    desktopPreferences: Boolean(input.desktopPreferences),
    screenSharing: sharingPlan(input.nodes, input.definitions?.selected),
    removals: removals(input.nodes, input.definitions),
  };
}

function sharingPlan(nodes: string[], definition: unknown) {
  if (!record(definition) || !Array.isArray(definition['workers'])) return [];
  return definition['workers'].flatMap((entry: unknown) => {
    if (
      !record(entry) ||
      typeof entry['id'] !== 'string' ||
      !nodes.includes(entry['id'])
    )
      return [];
    const sharing = entry['screenSharing'];
    return record(sharing) && typeof sharing['port'] === 'number'
      ? [{ node: entry['id'], port: sharing['port'] }]
      : [];
  });
}

/** Per worker, what turning its features off removes. Nothing is known to
 * be removed from a worker the applied configuration does not name. */
function removals(
  nodes: string[],
  definitions?: { applied: unknown; selected: unknown }
): SyncPlan['removals'] {
  if (!definitions) return [];
  const workers = (definition: unknown): Record<string, unknown>[] => {
    const list =
      typeof definition === 'object' && definition !== null
        ? (definition as Record<string, unknown>)['workers']
        : undefined;
    return Array.isArray(list)
      ? list.filter(
          (entry): entry is Record<string, unknown> =>
            typeof entry === 'object' && entry !== null
        )
      : [];
  };
  return nodes.flatMap((node) => {
    const before = workers(definitions.applied).find(
      (entry) => entry['id'] === node
    );
    if (!before) return [];
    const network = workers(definitions.selected).find(
      (entry) => entry['id'] === node
    )?.['network'] as { user?: unknown } | undefined;
    const removes = featureRemovals(
      workerFeatures(definitions.applied, node),
      workerFeatures(definitions.selected, node),
      typeof network?.user === 'string' ? network.user : 'the worker user'
    );
    return removes.length ? [{ node, removes }] : [];
  });
}

export const planSources = (workspace: string, root: string): string[] => [
  workspace,
  join(root, 'source'),
];

/** The plan, for people: one line per change. */
export function planText(plan: SyncPlan): string {
  const short = (revision: string | null) => revision?.slice(0, 12) ?? 'none';
  const lines = [
    plan.revision.from === plan.revision.to
      ? `Plan: the fleet stays at ${short(plan.revision.to)}.`
      : `Plan: ${short(plan.revision.from)} → ${short(plan.revision.to)} on ${plan.nodes.map((node) => node.node).join(', ') || 'no machine'}.`,
  ];
  if (!plan.known)
    lines.push(
      '  The applied revision is not in a local repository: tool and restart changes are unknown.'
    );
  for (const change of plan.tools)
    lines.push(
      `  ${change.tool} ${change.from ?? 'not installed'} → ${change.to ?? 'removed'}`
    );
  for (const restart of plan.restarts)
    lines.push(`  Restarts ${restart.service}: ${restart.reason}`);
  if (plan.desktopPreferences)
    lines.push(
      '  Sync the manager’s current T3 desktop preferences. A changed worker desktop restarts immediately, ending running turns.'
    );
  lines.push(...workerPlanText(plan));
  return lines.join('\n');
}

function workerPlanText(plan: SyncPlan): string[] {
  const lines: string[] = [];
  for (const sharing of plan.screenSharing ?? [])
    lines.push(
      `  Verify or configure GNOME desktop sharing on ${sharing.node}, tailnet-only TCP ${sharing.port}, with its persistent TLS identity and per-worker credential.`
    );
  for (const removal of plan.removals ?? [])
    lines.push(`  Removes from ${removal.node}: ${removal.removes.join(', ')}`);
  return lines;
}
