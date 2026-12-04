import { enrolledRoster } from '../enrolled-roster';
import { workerDashboard } from './worker-dashboard';
import { readParked } from '../state/workers';
import { workerPlacement } from './worker-placement';
import { meshChecks } from '../t3/mesh';
import { selectNodes } from '../config';
import { doctor } from '../manager';
import { FleetUsageError } from '../errors';
import { onboarding } from '../onboard';
import { makeReport, renderReport, reportExitCode } from '../report';
import { runCommand } from '../runner';
import schema from '../../schema/roster.schema.json';
import type { FleetConfig, FleetNode, NodeReport, Runner } from '../types';
import type { CommandOutcome } from './contracts';
import type { Settings } from './settings';
import { capabilities, timeout, validateOptions } from './options';
import type { CliOptions } from './options';
import { addNode, nodeFromOptions, readRoster } from './roster';
import { executeTailnet } from './tailnet';
import { probeSource } from './probe-source';
import { executeRepairCommand } from './repair';
import { scheduleCheck } from '../schedule-check';
import { readHistory } from '../state/history';
import { withUsage } from '../worker-activity';
import { activeNodes, appendUsage } from './worker-usage-report';
import { fleet, secret } from '../fleet-config';
import { appendTailnetLeftovers } from '../tailnet-cleanup';
import { fleetTailnetControl, type TailnetControl } from '../tailnet-control';
import { packageInfo } from '../package-info';
import { managerRuns } from './fleet-sync-checkout';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface FleetServices {
  run: Runner;
  source: () => Promise<string>;
  /** The tailnet control plane fleet.json declares, asked for devices
   * tagged as workers that no declared worker accounts for. Absent, or null,
   * check says nothing about them.
   */
  tailnet?: () => Promise<TailnetControl | null>;
  /** The commit the running package names; absent or null in a checkout. */
  revision?: string | null;
  /** Where the manager keeps its fleet-owned checkout of each revision. */
  runs?: string;
}

const SERVICES: FleetServices = {
  run: runCommand,
  source: probeSource,
  tailnet: () => fleetTailnetControl(fleet.tailnet, secret),
  revision: packageInfo().revision,
  runs: managerRuns(),
};

export async function executeFleet(
  command: string,
  options: CliOptions,
  settings: Settings,
  services: FleetServices = SERVICES
): Promise<CommandOutcome> {
  validateOptions(command, options);
  if (options.dashboard)
    return dashboardCommand(command, options, settings, services);
  if (options.placement)
    return placementCommand(command, options, settings, services);
  if (['repair', 'repairs'].includes(command))
    return executeRepairCommand(command, options, settings, services);
  if (['discover', 'health'].includes(command))
    return executeTailnet(command, options, settings, services);
  if (command === 'schema') return result(schema);
  if (command === 'add') return register(settings, options);
  const roster = options.local ? null : await readRoster(settings.config);
  const nodes = resolveNodes(command, options, roster);
  if (['nodes', 'onboard'].includes(command))
    return rosterResult(command, nodes, roster !== null);
  return diagnose(
    nodes,
    options,
    { ...settings, missingRoster: !roster },
    services
  );
}

async function dashboardCommand(
  command: string,
  options: CliOptions,
  settings: Settings,
  services: FleetServices
) {
  if (
    command !== 'doctor' ||
    options.local ||
    options.placement ||
    options.require !== undefined ||
    options.strict
  )
    throw new FleetUsageError(
      '--dashboard accepts worker scope (--node or --all) and --timeout.'
    );
  const roster = await readRoster(settings.config);
  const enrolled = roster ? enrolledRoster(fleet, roster) : null;
  const nodes = resolveNodes(command, options, enrolled);
  return workerDashboard(
    fleet.workers.filter(
      (worker) =>
        !options.node?.length || nodes.some((node) => node.id === worker.id)
    ),
    nodes,
    {
      parked: readParked(),
      run: services.run,
      timeoutMs: options.timeout === undefined ? 15_000 : timeout(options),
    }
  );
}

async function placementCommand(
  command: string,
  options: CliOptions,
  settings: Settings,
  services: FleetServices
) {
  if (command !== 'doctor' || options.local || options.all || options.require)
    throw new FleetUsageError(
      '--placement accepts --node to restrict the eligible workers.'
    );
  const roster = await readRoster(settings.config);

  const eligible = activeNodes(
    resolveNodes(
      command,
      options,
      roster ? enrolledRoster(fleet, roster) : null
    )
  );
  const placement = await workerPlacement(eligible, services.run);
  return result(
    placement,
    placement.node
      ? `Prefer ${placement.node} for the new turn.`
      : 'Queue the new turn until an eligible worker has capacity.'
  );
}

function rosterResult(
  command: string,
  nodes: FleetNode[],
  configured: boolean
): CommandOutcome {
  return result({
    version: 1,
    command,
    ok: true,
    ...(command === 'nodes' ? { configured } : {}),
    nodes:
      command === 'onboard'
        ? nodes.map((node) => onboarding(node, 'homelab'))
        : nodes,
  });
}

function resolveNodes(
  command: string,
  options: CliOptions,
  roster: FleetConfig | null
): FleetNode[] {
  if (!roster && !options.local && !['doctor', 'nodes'].includes(command))
    throw new FleetUsageError(
      'No fleet roster. Use enroll or the interactive Register action; use check --local for this machine.'
    );
  if (options.node?.length && !roster)
    throw new FleetUsageError(
      'Cannot select nodes without a roster. Use enroll first.'
    );
  return roster ? selectNodes(roster, options.node ?? []) : [];
}

function result(data: unknown, text?: string): CommandOutcome {
  return { exitCode: 0, data, ...(text ? { text } : {}) };
}

async function register(
  settings: Settings,
  options: CliOptions
): Promise<CommandOutcome> {
  const node = nodeFromOptions(options);
  const added = await addNode(settings.config, node, options.apply === true);
  return result({
    version: 1,
    command: 'add',
    ok: true,
    applied: options.apply === true,
    path: settings.config,
    // How the fleet state stands with the bucket after this change.
    ...(added.standing ? { state: added.standing } : {}),
    node,
    nodes: added.roster.nodes,
    next: options.apply
      ? 'Run workers --onboard, then check --json.'
      : 'Review this preview, then repeat with --apply --yes.',
  });
}

async function diagnose(
  nodes: FleetNode[],
  options: CliOptions,
  settings: Settings & { missingRoster: boolean },
  services: FleetServices
): Promise<CommandOutcome> {
  // A parked worker is not contacted; it is listed as parked.
  const active = activeNodes(nodes);
  const source = active.length ? await services.source() : undefined;
  const root = statusRoot(settings, services);
  const reports = await doctor(
    active,
    {
      root,
      local: options.local === true,
      required: capabilities(options.require),
      timeoutMs: timeout(options),
      ...(source ? { source } : {}),
    },
    services.run
  );
  explainMissingCheckout(reports, root);
  if (!options.local && settings.missingRoster) reports.push(missingRoster());
  reports[0]?.checks.push(scheduleCheck(readHistory(), new Date()));
  // What each worker is doing, unless only this manager is checked.
  const usage = await usageOf(
    reports,
    active,
    services.run,
    skipsFleet(options, settings)
  );
  // Devices tagged as workers that are no declared worker (#123).
  if (!skipsFleet(options, settings)) {
    await appendTailnetLeftovers(reports, fleet, services.tailnet, nodes);
    reports[0]!.checks.push(
      ...(await meshChecks(fleet, active, services.run, false))
    );
  }
  const report = {
    ...makeReport('doctor', reports),
    ...(usage ?? {}),
    coverage: {
      scope: options.local
        ? 'local'
        : options.node?.length
          ? 'selected'
          : 'all-configured',
      manager: true,
      configuredNodesTested: nodes.map((node) => node.id),
      rosterAvailable: !settings.missingRoster,
      note: 'Directed SSH checks from this manager only. T3 relay/peer and VS Code forwarding require operator tests.',
    },
  };
  return {
    exitCode: reportExitCode(report, options.strict === true),
    data: report,
    text: withUsage(renderReport(report), usage),
  };
}

/** What the manager and the workers are measured against. The published
 * package holds no Git history and no bun.lock, and whatever repository
 * surrounds it is the consumer's project: from a package it is the
 * fleet-owned checkout converge made of the commit the package names. A
 * checkout (development) is its own reference.
 */
function statusRoot(settings: Settings, services: FleetServices): string {
  const { revision, runs } = services;
  return revision && runs ? join(runs, revision) : settings.workspace;
}

/** The manager has not run converge at this package's commit yet (a
 * checkout is its own reference, so it always exists).
 */
function explainMissingCheckout(reports: NodeReport[], root: string): void {
  if (existsSync(root)) return;
  const check = reports[0]?.checks.find((item) => item.id === 'workspace');
  if (!check) return;
  check.summary =
    'This manager has no fleet-owned checkout of the commit this package names; it is made by converge.';
  check.remedy = {
    action:
      'Run homelab converge from the project that holds your fleet.json, then check again.',
  };
}

/** Only this manager is checked: what is said of the fleet is skipped. */
function skipsFleet(
  options: CliOptions,
  settings: { missingRoster: boolean }
): boolean {
  return Boolean(options.local || settings.missingRoster);
}

function usageOf(
  reports: NodeReport[],
  nodes: FleetNode[],
  run: Runner,
  skip: boolean
) {
  return skip ? Promise.resolve(null) : appendUsage(reports, nodes, { run });
}

function missingRoster(): NodeReport {
  return {
    node: 'fleet',
    checks: [
      {
        id: 'fleet:roster',
        status: 'fail',
        summary:
          'No developer fleet roster is configured. Only this manager could be checked; fleet-wide health is unknown.',
        remedy: {
          action:
            'Open personal --interactive and choose Register a developer computer, or run homelab enroll --help. Then run check --json.',
        },
      },
    ],
  };
}
