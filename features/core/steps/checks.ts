import { expect } from 'bun:test';
import { agentOomCheck } from '../../../src/platform/agent-oom-check';
import type { DataTable } from '../../support/gherkin';
import { failed, succeeded } from '../../support/commands';
import { powerRecoveryCheck } from '../../../src/power-recovery';
import { convergeProxy } from '../../../src/proxy-converge';
import { codingAuth, serviceAuth } from '../../../src/service-auth';
import agentRegistry from '../../../agents/registry.json';
import { toolchainChecks } from '../../../src/toolchain-checks';
import { workerAccessChecks } from '../../../src/worker-access-checks';
import {
  serviceRecoveryCheck,
  serviceState,
} from '../../../src/worker-host-checks';
import {
  hangEvidence,
  t3StabilityCheck,
} from '../../../src/platform/t3-service';
import {
  deadlineRestartsCheck,
  runningVersionCheck,
  t3RestartMarker,
} from '../../../src/platform/t3-service';
import { wipGuardCheck } from '../../../src/platform/wip-guard-check';
import { launcherCheck } from '../../../src/workstation-checks';
import type { Check } from '../../../src/types';
import { core, need, type CoreWorld } from './world';

/** The checks a machine runs on itself: each When runs one of them against
 * the commands the scenario described.
 */
const { Given, When, Then } = core;

function reported(world: CoreWorld, checks: Check[]): void {
  world.checks = checks;
  world.outcome = checks;
}

When(
  /^the "(codex|claude)" sign-in is checked$/,
  async (world, agent: 'codex' | 'claude') => {
    reported(world, await codingAuth(agent, world.commands.run));
  }
);

When(
  'the sign-ins of every agent CLI the registry names are checked',
  async (world) => {
    reported(world, [
      ...(await codingAuth('claude', world.commands.run)),
      ...(await codingAuth('codex', world.commands.run)),
      ...(await serviceAuth(world.commands.run)),
    ]);
  }
);

/** The agent CLIs: every tool of agents/registry.json, and Copilot CLI,
 * which signs in with the node's GitHub sign-in.
 */
const AGENT_CLIS = [...Object.keys(agentRegistry.defaults), 'copilot'];

Then('there is an "auth:" check for each of them', (world) => {
  const ids = (world.checks ?? []).map((check) => check.id);
  for (const cli of AGENT_CLIS) expect(ids).toContain(`auth:${cli}`);
});

Then(
  'every "auth:" check that is skipped or not applicable states its reason',
  (world) => {
    const quiet = (world.checks ?? []).filter(
      (check) =>
        check.id.startsWith('auth:') &&
        (check.status === 'skip' || check.status === 'not-applicable')
    );
    expect(quiet.length).toBeGreaterThan(0);
    for (const check of quiet) expect(check.summary.length).toBeGreaterThan(30);
  }
);

When('the sign-ins to the services are checked', async (world) => {
  reported(world, await serviceAuth(world.commands.run));
});

Given(
  'the doctor of the checkout reports ok, with these checks:',
  (world, table: DataTable) => {
    world.commands.otherwise = succeeded(
      JSON.stringify({ ok: true, checks: table.hashes() })
    );
  }
);

When(
  'the toolchain of the checkout at {string} is checked',
  async (world, checkout: string) => {
    reported(world, await toolchainChecks(checkout, world.commands.run));
  }
);

When('the access of the worker is checked', async (world) => {
  reported(world, await workerAccessChecks(world.commands.run));
});

When(
  'the recovery of the worker after a power loss is checked',
  async (world) => {
    reported(world, [await powerRecoveryCheck(world.commands.run)]);
  }
);

When("the worker's service recovery is checked", async (world) => {
  reported(world, [await serviceRecoveryCheck(world.commands.run)]);
});

When('the release of the running T3 is checked', async (world) => {
  reported(world, [await runningVersionCheck(world.commands.run, 1000)]);
});

Given(
  'the guard logged runs of {int} seconds and {int} MiB, and of {int} seconds and {int} MiB',
  (world, s1: number, m1: number, s2: number, m2: number) => {
    const line = (seconds: number, peak: number) =>
      JSON.stringify({ event: 'run', seconds, peak_mib: peak });
    world.commands.answer(
      (command) =>
        command
          .join(' ')
          .startsWith(
            'journalctl --user --quiet --unit=personal-worker-wip-guard.service'
          ),
      succeeded(`${line(s1, m1)}\n${line(s2, m2)}\n`)
    );
  }
);

When('the runs of the work-in-progress guard are checked', async (world) => {
  reported(world, [await wipGuardCheck(world.commands.run)]);
});

When('the restarts of T3 at a deadline are checked', async (world) => {
  reported(world, [await deadlineRestartsCheck(world.commands.run)]);
});

/** The home of the worker the scenario's watchdog log is under. */
const HOME = '/home/dev';

When('the memory kills inside agent scopes are checked', async (world) => {
  reported(world, [await agentOomCheck(world.commands.run, HOME)]);
});

Given(
  'the kernel killed {string} inside agent scopes and {string} elsewhere',
  (world, inside: string, elsewhere: string) => {
    const line = (task: string, group: string) =>
      `oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=/,mems_allowed=0,oom_memcg=${group},task_memcg=${group},task=${task},pid=1,uid=1000`;
    const lines = [
      ...inside
        .split(',')
        .filter(Boolean)
        .map((task) =>
          line(
            task,
            '/user.slice/user-1000.slice/user-1000.slice/app.slice/app-t3code-agents.slice/t3code-claude-fixture.scope'
          )
        ),
      ...elsewhere
        .split(',')
        .filter(Boolean)
        .map((task) => line(task, '/user.slice/other.scope')),
    ];
    world.commands.answer(
      (command) => command.join(' ').includes('--dmesg'),
      succeeded(lines.join('\n') + '\n')
    );
    // The wrapper's own log is absent.
    world.commands.answer(
      (command) => command[0] === 'tail',
      failed('No such file or directory')
    );
  }
);

When('the stability of T3 is checked', async (world) => {
  reported(world, [await t3StabilityCheck(world.commands.run, HOME)]);
});

When('the evidence of hangs of T3 is read', async (world) => {
  world.outcome = await hangEvidence(world.commands.run, HOME);
});

Then('the evidence says {string}', (world, text: string) => {
  expect(world.outcome).toContain(text);
});

Given(
  'the watchdog of T3 logged {int} restarts for unresponsiveness, with the newest snapshot {string}, and {int} slow probes among {int} in the last 24 hours',
  (world, restarts: number, snapshot: string, slow: number, probes: number) => {
    const now = Math.floor(Date.now() / 1000);
    const lines = [
      ...Array.from({ length: probes }, (_, at) =>
        JSON.stringify({
          t: now - 60 * (at + 1),
          event: 'probe',
          ok: true,
          ms: at < slow ? 2500 : 5,
        })
      ),
      ...Array.from({ length: restarts }, (_, at) =>
        JSON.stringify({
          t: now - 600 * (at + 1),
          event: 'restarted',
          cause: 'unresponsive',
          snapshot: at === 0 ? snapshot : `${snapshot}-${at}`,
        })
      ),
      // Older than a day: not counted.
      JSON.stringify({
        t: now - 90_000,
        event: 'restarted',
        cause: 'unresponsive',
      }),
    ];
    world.commands.answer(
      (command) =>
        command.join(' ').startsWith('tail -n') &&
        command.join(' ').endsWith('/.local/state/personal/t3-watchdog.ndjson'),
      succeeded(lines.join('\n') + '\n')
    );
  }
);

Given(
  'a restart of T3 has been deferred for {int} hours',
  (world, hours: number) => {
    const since = Math.floor(Date.now() / 1000) - hours * 3600;
    world.commands.answer(
      (command) => command.join(' ') === `cat ${t3RestartMarker(1000)}`,
      succeeded(`${since}\n`)
    );
  }
);

When('the public homelab launcher is checked', async (world) => {
  reported(world, [await launcherCheck(world.commands.run)]);
});

When(
  'the proxy is converged on {string} at the revision {string}',
  async (world, node: string, revision: string) => {
    reported(world, await convergeProxy(node, revision, world.commands.run));
  }
);

When(
  'systemd shows the service {string} as:',
  (world, name: string, properties: string) => {
    // systemctl ends every property it shows, the last too, with a line break.
    world.text = serviceState(name, `${properties}\n`);
  }
);

Then('the service is reported as {string}', (world, text: string) => {
  expect(need(world, world.text, 'a service')).toBe(text);
});

Then(
  'the report of the service starts with {string}',
  (world, text: string) => {
    expect(need(world, world.text, 'a service')).toStartWith(text);
  }
);
