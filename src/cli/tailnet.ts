import { desktopEndpoint } from '../screen-sharing';
import { workerHealthText } from './worker-health-output';
import { fleetReference } from './fleet-reference';
import {
  managedHealthScope,
  appendManagerLinks,
  appendWorkerRoutes,
  appendDashboardEvidence,
} from './managed-health';
import { discoverTailnet, type Tailnet } from '../tailscale';
import type { FleetNode, NodeReport, Runner } from '../types';
import { appendPublicReachability } from '../public-reachability';
import { tailnetHealth } from '../tailnet-health';
import { makeReport, renderReport, reportExitCode } from '../report';
import { readRoster } from './roster';
import { publicHubUrl } from '../monitoring/beszel';
import { stableUrls } from './fleet-sync-output';
import { timeout } from './options';
import { appendUsage } from './worker-usage-report';
import { appendTailnetLeftovers } from '../tailnet-cleanup';
import { fleet } from '../fleet-config';
import { withUsage } from '../worker-activity';
import type { FleetServices } from './fleet';
import type { Settings } from './settings';
import type { CliOptions } from './options';
import type { CommandOutcome } from './contracts';

export async function executeTailnet(
  command: string,
  options: CliOptions,
  settings: Settings,
  services: FleetServices
): Promise<CommandOutcome> {
  const { tailnet, discovered, registered, coverage } = await healthContext(
    command,
    options,
    settings,
    services
  );
  if (command === 'discover') {
    const ok = tailnet.checks.every((check) => check.status === 'pass');
    return {
      exitCode: ok ? 0 : 1,
      data: {
        version: 1,
        command,
        ok,
        coverage,
        computers: tailnet.computers,
        checks: tailnet.checks,
      },
    };
  }
  const nodes = await tailnetHealth(
    tailnet,
    registered,
    {
      workerRouteEvidence: options.workers === true,
      ...(options.workers ? { reference: fleetReference() } : {}),
      includeManagerReport: options.workers !== true,
      root: settings.workspace,
      timeoutMs: timeout({ ...options, timeout: options.timeout ?? '300000' }),
      source: services.source,
    },
    services.run
  );
  if (options.managed)
    await appendManagerLinks(nodes, registered, services.run);
  // From the manager, outside the tailnet: optional, it never blocks readiness.
  if (options.workers) {
    await appendPublicReachability(nodes, services.run);
    await appendDesktopEndpoints(nodes, discovered, services.run);
  }
  // The hub runs on the manager, which worker scope deliberately filters out of
  // `tailnet`; its visibility comes from the unfiltered discovery.
  const dashboard = options.workers
    ? await workerFleetEvidence(nodes, discovered, registered, services)
    : null;
  // Parked workers, and what each active one is doing (uptime, agent turns).
  const usage = options.managed
    ? await appendUsage(nodes, registered, {
        run: services.run,
        computers: discovered.computers,
      })
    : null;
  const report = { ...makeReport('health', nodes), ...(usage ?? {}) };
  const exitCode = reportExitCode(report, true);
  const verified = exitCode === 0;
  return {
    exitCode,
    data: {
      ...report,
      ok: verified,
      ...(options.workers ? { dashboardUrl: publicDashboard(dashboard) } : {}),
      coverage: {
        ...coverage,
        verified,
        inspected: nodes.filter((node) => node.snapshot).length,
      },
    },
    text: withUsage(
      options.workers
        ? workerHealthText(
            { ...report, ok: verified },
            coverage,
            publicDashboard(dashboard)
          )
        : `${stableUrls(renderReport({ ...report, ok: verified }))}\nCoverage: ${coverage.computers} visible computers; ${coverage.excludedMobile} mobile devices excluded.\n${coverage.limitation}`,
      usage
    ),
  };
}

/** What the canonical worker fleet is checked for beyond each worker: the
 * dashboard's evidence, and devices tagged as workers that are no declared
 * worker (#123). Returns the private hub address.
 */
async function workerFleetEvidence(
  nodes: NodeReport[],
  discovered: Tailnet,
  registered: FleetNode[],
  services: FleetServices
): Promise<string | null> {
  await appendWorkerRoutes(nodes, registered, discovered, services.run);
  const dashboard = await appendDashboardEvidence(nodes, discovered);
  await appendTailnetLeftovers(nodes, fleet, services.tailnet, registered);
  return dashboard;
}

/** Shown to people: the stable public name, never the tailnet address. */
function publicDashboard(privateHub: string | null): string | null {
  return privateHub ? publicHubUrl() : null;
}

async function healthContext(
  command: string,
  options: CliOptions,
  settings: Settings,
  services: FleetServices
) {
  const discovered = await discoverTailnet(services.run);
  const roster =
    command === 'health' ? await readRoster(settings.config) : null;
  const registered = roster === null ? [] : roster.nodes;
  const managed = options.managed
    ? managedHealthScope(discovered, registered, options.workers !== true)
    : null;
  const tailnet = managed === null ? discovered : managed.tailnet;
  const coverage = {
    scope: options.workers
      ? 'canonical-workers'
      : options.managed
        ? 'canonical-fleet-and-manager'
        : 'tailscale-visible-computers',
    excludedUnmanaged: managed === null ? [] : managed.excluded,
    computers: tailnet.computers.length,
    excludedMobile: tailnet.excludedMobile,
    limitation:
      'This manager can inspect only devices visible to its Tailscale account/ACLs. Other tailnets, hidden devices and all-pairs connectivity are not verified.',
  };
  return {
    tailnet,
    discovered,
    registered: managed === null ? registered : managed.nodes,
    coverage,
  };
}

async function appendDesktopEndpoints(
  nodes: NodeReport[],
  discovered: Tailnet,
  run: Runner
) {
  for (const machine of fleet.workers) {
    if (!machine.screenSharing || !machine.network) continue;
    const name = machine.network.tailscaleName;
    const peer = discovered.computers.find(
      (p) => p.dns.toLowerCase() === name.toLowerCase()
    );
    const report = nodes.find((n) => n.node === machine.id || n.node === name);
    if (report)
      report.checks.push(
        await desktopEndpoint(
          peer?.ips[0],
          machine.screenSharing.port,
          report.checks,
          run
        )
      );
  }
}
