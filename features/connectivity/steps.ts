import { expect } from 'bun:test';
import { World, steps, type DataTable } from '../support/gherkin';
import { Commands, succeeded, failed } from '../support/commands';
import { declareFleet, workersOf } from '../support/fleet';
import { sshPolicyCheck, type SshPrincipal } from '../../src/ssh-policy';
import { sshConnectivity } from '../../src/ssh-health';
import { deployWorker } from '../../src/cli/fleet-sync-worker';
import { fleet } from '../../src/fleet-config';
import { appendWorkerRoutes } from '../../src/cli/managed-health';
import type { Check, FleetNode, NodeReport } from '../../src/types';

export class ConnectivityWorld extends World {
  commands = new Commands();
  map: unknown;
  source: SshPrincipal = { id: '', ips: [] };
  checks: Check[] = [];
  routeReadiness: NodeReport['routeReadiness'];
}
export const connectivity = steps<ConnectivityWorld>();
const { Given, When, Then } = connectivity;

Given('the destination effective SSH policy is:', (world, text: string) => {
  world.map = JSON.parse(text);
});
Given(
  'the source node {string} has address {string}',
  (world, id: string, ip: string) => {
    world.source = { id, ips: [ip] };
  }
);
When(
  'durable unattended SSH to account {string} is checked',
  (world, user: string) => {
    world.checks = [sshPolicyCheck(world.map, world.source, user)];
  }
);
Then('the connectivity checks are:', (world, table: DataTable) => {
  expect(
    world.checks.map(({ id, status }) => ({ id, status: String(status) }))
  ).toEqual(
    table.hashes().map((row) => ({ id: row['id']!, status: row['status']! }))
  );
});
Then('the connectivity summary is {string}', (world, summary: string) => {
  expect(world.checks[0]?.summary).toBe(summary);
});
Then('the connectivity report excludes {string}', (world, value: string) => {
  expect(JSON.stringify(world.checks)).not.toContain(value);
});
Given('native SSH is declared for the example fleet', (world) => {
  declareFleet(world, (fleet) => {
    fleet['nativeSsh'] = true;
  });
});
Given(
  'the connectivity command containing {string} answers:',
  (world, command: string, text: string) => {
    world.commands.answer(command, succeeded(text));
  }
);
Given(
  'the connectivity command containing {string} fails with {string}',
  (world, command: string, text: string) => {
    world.commands.answer(command, failed(text));
  }
);
When(
  'the manager verifies connectivity to {string}',
  async (world, id: string) => {
    world.checks = await sshConnectivity(
      { id, ssh: id, workspace: '/tmp/unused', required: ['worker'] },
      world.commands.run
    );
  }
);
Then(
  'connectivity check {string} is {string}',
  (world, id: string, status: string) => {
    expect(String(world.checks.find((check) => check.id === id)?.status)).toBe(
      status
    );
  }
);
Then(
  'every connectivity subprocess has a deadline of at most {int} milliseconds',
  (world, milliseconds: number) => {
    for (const call of world.commands.calls)
      expect(call.options?.timeoutMs).toBeLessThanOrEqual(milliseconds);
  }
);
Then('connectivity makes no changes to a machine', (world) => {
  for (const { command } of world.commands.calls)
    expect(command.join(' ')).not.toMatch(
      /systemctl|tailscale set|tailscale up|launchctl|ansible-playbook/
    );
});

When(
  'the manager verifies connectivity to {string} twice',
  async (world, id: string) => {
    const node = {
      id,
      ssh: id,
      workspace: '/tmp/unused',
      required: ['worker' as const],
    };
    world.checks = await sshConnectivity(node, world.commands.run);
    expect(await sshConnectivity(node, world.commands.run)).toEqual(
      world.checks
    );
  }
);
Then(
  'every SSH connectivity probe requires strict trust and a fresh unattended session',
  (world) => {
    for (const { command } of world.commands.calls.filter(
      ({ command }) => command[0] === 'ssh'
    )) {
      for (const option of [
        'StrictHostKeyChecking=yes',
        'BatchMode=yes',
        'ControlPath=none',
        'ControlMaster=no',
        'UpdateHostKeys=no',
      ])
        expect(command).toContain(option);
    }
  }
);

When(
  'the worker {string} converges twice to revision {string}',
  async (world, id: string, revision: string) => {
    const node = {
      id,
      ssh: id,
      workspace: '/home/dev/.local/share/personal/fleet',
      required: ['worker' as const],
    };
    const deployment = {
      definition: fleet,
      playbook: async () => succeeded(),
      converge: async () => ({ node: id, checks: [] }),
      control: async () => null,
      computers: async () => [],
      readyBefore: [id],
      acceptsTailnetKey: false,
      verifyConnectivity: (target: FleetNode) =>
        sshConnectivity(target, world.commands.run),
    };
    const first = await deployWorker(node, revision, deployment);
    const second = await deployWorker(node, revision, deployment);
    expect(second.checks).toEqual(first.checks);
    world.checks = second.checks;
  }
);

Given(
  'worker {string} declares the managed Connect origin {string}',
  (world, id: string, origin: string) => {
    declareFleet(world, (example) => {
      const worker = workersOf(example).find((entry) => entry['id'] === id)!;
      worker['t3ConnectOrigin'] = origin;
    });
  }
);
Given(
  'the connectivity command containing {string} times out',
  (world, command: string) => {
    world.commands.answer(command, {
      ...failed('private diagnostic detail'),
      reason: 'timeout',
    });
  }
);
When(
  'the manager measures routes to {string} with enrolled environment {string} and tailnet IP {string}',
  async (world, id: string, identity: string, ip: string) => {
    const machine = fleet.workers.find((worker) => worker.id === id)!;
    const dns = machine.network!.tailscaleName;
    const reports: NodeReport[] = [{ node: dns, checks: [] }];
    await appendWorkerRoutes(
      reports,
      [
        {
          id,
          ssh: id,
          workspace: '/tmp/unused',
          required: ['worker'],
          tailscaleId: id,
          t3EnvironmentId: identity,
        },
      ],
      {
        checks: [],
        excludedMobile: 0,
        computers: [
          {
            id,
            dns,
            name: id,
            os: 'linux',
            ips: [ip],
            online: false,
            self: false,
          },
        ],
      },
      world.commands.run
    );
    world.checks = reports[0]!.checks;
    world.routeReadiness = reports[0]!.routeReadiness;
  }
);
Then('worker route readiness is {string}', (world, readiness: string) => {
  expect(String(world.routeReadiness)).toBe(readiness);
});
Then('the worker route evidence is:', (world, table: DataTable) => {
  expect(
    world.checks.map(({ id, status, result, durationMs }) => ({
      id,
      status: String(status),
      result: String(result),
      measured: String(
        durationMs !== undefined &&
          Number.isFinite(durationMs) &&
          durationMs >= 0
      ),
    }))
  ).toEqual(
    table.hashes().map((row) => ({
      id: row['id']!,
      status: row['status']!,
      result: row['result']!,
      measured: row['measured']!,
    }))
  );
});

Then(
  'the summary for connectivity check {string} includes {string}',
  (world, id: string, value: string) => {
    expect(world.checks.find((check) => check.id === id)?.summary).toContain(
      value
    );
  }
);
Then(
  'the remedy for connectivity check {string} includes {string}',
  (world, id: string, value: string) => {
    expect(
      world.checks.find((check) => check.id === id)?.remedy?.action
    ).toContain(value);
  }
);
