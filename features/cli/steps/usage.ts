import { expect } from 'bun:test';
import { changeWorkers } from '../../../src/state/workers';
import { stateContext } from '../../../src/state/sync';
import { ACTIVITY_PROBE } from '../../../src/worker-activity';
import type { Check } from '../../../src/types';
import { makeReport, reportExitCode } from '../../../src/report';
import { succeeded } from '../../support/commands';
import { declareFleet, workersOf } from '../../support/fleet';
import type { DataTable } from '../../support/gherkin';
import { machine } from './machine';
import { cli, outcome, temporary, type CliWorld } from './world';

/** What check says of each worker beyond its health: parked or
 * active, and what an active one is doing.
 */
const { Given, Then } = cli;

async function ownState(world: CliWorld): Promise<void> {
  if (world.names['STATE']) return;
  const before = process.env['HOMELAB_STATE'];
  world.names['STATE'] = await temporary(world, 'fleet-usage-');
  process.env['HOMELAB_STATE'] = world.names['STATE'];
  world.defer(() => {
    process.env['HOMELAB_STATE'] = before;
  });
}

Given(
  'the fleet state records {string} as parked at {string}',
  async (world, id: string, at: string) => {
    await ownState(world);
    await changeWorkers(stateContext(machine(world).commands.run), () => ({
      [id]: { parkedAt: at },
    }));
  }
);

/** The restarts the watchdog of each worker logged, by world. */
const restarts = new WeakMap<CliWorld, Record<string, number>>();

Given(
  'the watchdog of {string} restarted its T3 {int} times in the last 24 hours because it did not answer',
  (world, id: string, times: number) => {
    restarts.set(world, { ...restarts.get(world), [id]: times });
  }
);

Given(
  /^the T3 of "([^"]+)" runs (\d+) agent turns?, its last agent activity was at "([^"]+)", and it is up (\d+) seconds$/,
  (world, id: string, running: string, last: string, uptime: string) => {
    machine(world).commands.answer(
      (command) =>
        command[0] === 'ssh' &&
        command.at(-1) === ACTIVITY_PROBE &&
        command.includes(id),
      () => {
        const logged = restarts.get(world)?.[id];
        // A worker with a watchdog log has its restarts after a marker line.
        const watchdog =
          logged === undefined
            ? ''
            : `watchdog\n${Array.from(
                { length: logged },
                (_, index) =>
                  JSON.stringify({
                    t: Math.floor(Date.now() / 1000) - 60 * (index + 1),
                    event: 'restarted',
                    cause: 'unresponsive',
                  }) + '\n'
              ).join('')}`;
        return succeeded(
          `${uptime}.25\n${JSON.stringify({ version: 1, running: Number(running), lastActivity: last })}\n${watchdog}`
        );
      }
    );
  }
);

Given(
  'fleet.json declares that a worker is idle after {int} hours, and these hourly rates:',
  (world, hours: number, table: DataTable) => {
    const rates = table.rowsHash();
    declareFleet(world, (fleet) => {
      fleet['parking'] = { idleAfterHours: hours };
      for (const worker of workersOf(fleet)) {
        const rate = rates[worker['id'] as string];
        if (rate) {
          const [amount, currency] = rate.split(' ');
          worker['billing'] = { hourlyRate: Number(amount), currency };
        }
      }
    });
  }
);

const usage = (world: CliWorld) =>
  outcome(world).data as {
    workers: Record<string, unknown>[];
    usage: Record<string, unknown>;
  };

Then(
  'in the answer, the worker {string} has:',
  (world, id: string, table: DataTable) => {
    const worker = usage(world).workers.find((entry) => entry['id'] === id);
    const expected = Object.fromEntries(
      Object.entries(table.rowsHash()).map(([key, value]) => [
        key,
        JSON.parse(value) as unknown,
      ])
    );
    expect(worker).toMatchObject(expected);
  }
);

Then(
  'in the answer, the worker {string} has no {string}',
  (world, id: string, field: string) => {
    const worker = usage(world).workers.find((entry) => entry['id'] === id);
    expect(worker).toBeDefined();
    expect(worker![field]).toBeUndefined();
  }
);

Then('in the answer, the usage is:', (world, table: DataTable) => {
  expect(usage(world).usage).toEqual(
    Object.fromEntries(
      Object.entries(table.rowsHash()).map(([key, value]) => [
        key,
        JSON.parse(value) as unknown,
      ])
    )
  );
});

Then(
  'the check {string} of {string} says {string}',
  (world, id: string, node: string, text: string) => {
    const report = outcome(world).data as {
      nodes: { node: string; checks: { id: string; summary: string }[] }[];
    };
    const found = report.nodes
      .find((entry) => entry.node === node)
      ?.checks.find((check) => check.id === id);
    expect(found?.summary).toContain(text);
  }
);

Then(
  'every check of {string} is not applicable, which fails nothing even under --strict',
  (world, node: string) => {
    const report = outcome(world).data as {
      nodes: { node: string; checks: { status: string }[] }[];
    };
    const checks = report.nodes.find((entry) => entry.node === node)!.checks;
    expect(checks.length).toBeGreaterThan(0);
    for (const check of checks) expect(check.status).toBe('not-applicable');
    // Judged as --strict judges a report that holds only this worker.
    expect(
      reportExitCode(
        makeReport('doctor', [{ node, checks: checks as Check[] }]),
        true
      )
    ).toBe(0);
  }
);
