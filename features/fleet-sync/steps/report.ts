import { measureParity } from '../../../src/version-parity';
import { fleet } from '../../../src/fleet-config';
import { expect } from 'bun:test';
import { managerText, splitSummary } from '../../../src/cli/fleet-sync-output';
import {
  applyAcceptance,
  enforceParity,
} from '../../../src/cli/fleet-sync-remote';
import {
  reconcileObservations,
  type ManagerNode,
  type ManagerReport,
} from '../../../src/manager-sync';
import type { DataTable } from '../../support/gherkin';
import {
  checkFrom,
  escaped,
  fleetSync,
  type FleetSyncWorld,
} from '../support/world';

const { Given, When, Then } = fleetSync;

/** A report as converge builds it, and what was printed of it. */
interface Printing {
  report: ManagerReport | undefined;
  printed: string;
  split: { code: string; detail: string } | undefined;
}
const states = new WeakMap<FleetSyncWorld, Printing>();

function state(world: FleetSyncWorld): Printing {
  let found = states.get(world);
  if (!found) {
    found = { report: undefined, printed: '', split: undefined };
    states.set(world, found);
  }
  return found;
}

Given(
  'a converge report that applied the revision {string}, with the dashboard {string}',
  (world, revision: string, dashboardUrl: string) => {
    state(world).report = {
      ok: true,
      desiredRevision: revision,
      applied: true,
      candidates: 0,
      dashboardUrl,
      checks: [],
      nodes: [],
    } as unknown as ManagerReport;
  }
);

Given(
  /^the worker "([^"]*)", online and applied at (?:no revision|"([^"]*)") after (\d+) ms, reports:$/,
  (
    world,
    node: string,
    applied: string | undefined,
    durationMs: number,
    table: DataTable
  ) => {
    state(world).report!.nodes.push({
      node,
      role: 'worker',
      reachability: 'online',
      appliedRevision: applied ?? null,
      durationMs: Number(durationMs),
      checks: table.hashes().map(checkFrom),
    } as unknown as ManagerNode);
  }
);

Given(
  'the report says the revision was selected by:',
  (world, text: string) => {
    state(world).report!.selectedBy = JSON.parse(text) as NonNullable<
      ManagerReport['selectedBy']
    >;
  }
);

Given('the report says the revision replaces {string}', (world, revision) => {
  state(world).report!.replacedRevision = revision as string;
});

Given(
  'the report says the release is {string} from {string} on {string}',
  (world, version: string, revision: string, committedAt: string) => {
    state(world).report!.homelab = { version, revision, committedAt };
  }
);

Given(
  'the worker {string} runs the release {string} from {string}',
  (world, node: string, revision: string, committedAt: string) => {
    const found = state(world).report!.nodes.find(
      (entry) => entry.node === node
    );
    found!.homelab = { version: null, revision, committedAt };
  }
);

When(
  'the report is printed in plain text, for a run of {int} ms saved at {string}',
  (world, durationMs: number, reportPath: string) => {
    state(world).printed = managerText(state(world).report!, {
      reportPath,
      durationMs,
    });
  }
);

Given(
  'convergence measures each worker again and reports:',
  (world, table: DataTable) => {
    for (const node of state(world).report!.nodes)
      reconcileObservations(node, table.hashes().map(checkFrom));
  }
);

When(
  /^the report is accepted (with|without) the zero-warning policy$/,
  (world, policy: string) => {
    const report = state(world).report!;
    applyAcceptance(report, policy === 'with');
    state(world).printed = managerText(report);
  }
);

Then(
  'the applied report records {int} warnings and acceptance {word}',
  (world, warnings: number, accepted: string) => {
    const report = state(world).report!;
    expect(report.applied).toBe(true);
    expect(report.acceptance?.warnings).toBe(warnings);
    expect(report.acceptance?.accepted).toBe(accepted === 'true');
    expect(report.ok).toBe(accepted === 'true');
  }
);

Then(
  'each worker retains {int} earlier observations',
  (world, count: number) => {
    for (const node of state(world).report!.nodes)
      expect(node.earlierChecks).toHaveLength(count);
  }
);

When('the report is printed in plain text', (world) => {
  state(world).printed = managerText(state(world).report!);
});

When('the report is printed in color', (world) => {
  state(world).printed = managerText(state(world).report!, { color: true });
});

Then('the first line printed is {string}', (world, line: string) => {
  expect(state(world).printed.split('\n')[0]).toBe(line);
});

Then('the grid printed has these lines:', (world, table: DataTable) => {
  // Columns are padded with spaces; a line is its cells and nothing else.
  for (const cells of table.raw())
    expect(state(world).printed).toMatch(
      new RegExp(`^${cells.map(escaped).join(' +')}$`, 'm')
    );
});

Then('the printed report contains {string}', (world, text: string) => {
  expect(state(world).printed).toContain(text);
});

Then('the printed report does not name {string}', (world, text: string) => {
  expect(state(world).printed).not.toMatch(new RegExp(escaped(text)));
});

Then(
  'the printed report names {string} {int} time',
  (world, text: string, count: number) => {
    expect(
      state(world).printed.match(new RegExp(escaped(text), 'g'))
    ).toHaveLength(count);
  }
);

const COLOR = /\u001b\[/;

Then('the printed report has no color', (world) => {
  expect(state(world).printed).not.toMatch(COLOR);
});

Then('the printed report has color', (world) => {
  expect(state(world).printed).toMatch(COLOR);
});

Then('nothing in the printed report is red', (world) => {
  // Red is the color 31, alone or after other attributes.
  expect(state(world).printed).not.toMatch(/\u001b\[(?:\d+;)*31m/);
});

Then('the printed report dims {string}', (world, text: string) => {
  expect(state(world).printed).toMatch(
    new RegExp(`\u001b\\[2m${escaped(text)}`)
  );
});

When('the summary {string} is split', (world, summary: string) => {
  state(world).split = splitSummary(summary);
});

Then(
  'its code is {string} and its detail is {string}',
  (world, code: string, detail: string) => {
    expect(state(world).split).toEqual({ code, detail });
  }
);

When('version parity is measured for the declared fleet', (world) => {
  const report = state(world).report!;
  report.versionParity = measureParity(fleet, report);
});
Then(
  'the parity report lists every unmeasured machine as pending for {string}',
  (world, reason: string) => {
    const parity = state(world).report!.versionParity!;
    expect(parity.complete).toBe(false);
    expect(parity.nodes).toEqual(
      [fleet.manager, ...fleet.workers].map((machine) => ({
        node: machine.id,
        pending: [reason],
      }))
    );
  }
);

Given(
  'the manager verified its revision and these versions:',
  (world, table: DataTable) => {
    const report = state(world).report!;
    report.nodes.push({
      node: fleet.manager.id,
      role: 'manager',
      reachability: 'online',
      desiredRevision: report.desiredRevision,
      appliedRevision: report.desiredRevision,
      durationMs: 0,
      checks: table
        .list()
        .map((id) => ({ id, status: 'pass', summary: 'verified' })),
    });
  }
);
Given('the workers are awaiting pull verification', (world) => {
  const report = state(world).report!;
  report.applied = false;
  for (const worker of fleet.workers)
    report.nodes.push({
      node: worker.id,
      role: 'worker',
      reachability: 'online',
      desiredRevision: report.desiredRevision,
      appliedRevision: null,
      verificationPending: true,
      durationMs: 0,
      checks: [
        { id: 'worker:pull-sync', status: 'pass', summary: 'published' },
      ],
    });
});
Given(
  'the deployment publication check is {string}',
  (world, status: 'pass' | 'fail') => {
    state(world).report!.checks.push({
      id: 'deployment:publish',
      status,
      summary: 'publication',
    });
  }
);
When('parity and acceptance are evaluated for publication', (world) => {
  const report = state(world).report!;
  enforceParity({ ...fleet, softwarePolicy: 'latest-supported' }, report, true);
  applyAcceptance(report, false);
  state(world).printed = managerText(report);
});
Then(
  'worker parity remains incomplete and publication acceptance is {word}',
  (world, accepted: string) => {
    const report = state(world).report!;
    expect(report.versionParity?.complete).toBe(false);
    expect(report.ok).toBe(accepted === 'true');
    expect(report.acceptance?.accepted).toBe(report.ok);
  }
);
