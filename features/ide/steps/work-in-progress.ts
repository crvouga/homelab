import { expect } from 'bun:test';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import type { DataTable } from '../../support/gherkin';
import { ide, ROOT, type IdeWorld } from './world';

const { Given, When, Then } = ide;

const guard = join(ROOT, 'ansible/ubuntu/wip-guard.py');

interface Line {
  worktree?: string;
  action?: string;
  reason?: string;
  event?: string;
  worktrees?: number;
  visited?: number;
  deferred?: number;
  seconds?: number;
  peak_mib?: number;
}

interface Place {
  root: string;
  remote: string;
  worktree: string;
  state: string;
  head?: string;
  /** The lines the latest run printed. */
  log: Line[];
}
const places = new WeakMap<IdeWorld, Place>();
const place = (world: IdeWorld): Place => places.get(world)!;

function git(cwd: string, ...args: string[]): string {
  return raw(cwd, ...args).trim();
}

function raw(cwd: string, ...args: string[]): string {
  const out = Bun.spawnSync(['git', '-c', 'safe.directory=*', ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
      GIT_COMMITTER_NAME: 'fixture',
      GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
    },
  });
  expect(out.exitCode).toBe(0);
  return out.stdout.toString();
}

Given(
  'an agent worktree on the branch {string} whose remote holds its first commit',
  (world, branch: string) => {
    const base = world.directory('ide-wip-');
    const remote = join(base, 'remote.git');
    const root = join(base, 'worktrees');
    const worktree = join(root, 'project', 'task');
    mkdirSync(worktree, { recursive: true });
    git(base, 'init', '--quiet', '--bare', remote);
    git(worktree, 'init', '--quiet', '-b', branch);
    writeFileSync(join(worktree, 'README.md'), 'first\n');
    git(worktree, 'add', 'README.md');
    git(worktree, 'commit', '--quiet', '-m', 'first');
    git(worktree, 'remote', 'add', 'origin', remote);
    git(worktree, 'push', '--quiet', '-u', 'origin', branch);
    places.set(world, {
      root,
      remote,
      worktree,
      state: join(base, 'state'),
      log: [],
    });
  }
);

Given(
  'the worktree has a changed file {string} and a new file {string}',
  (world, changed: string, created: string) => {
    writeFileSync(join(place(world).worktree, changed), 'changed\n');
    writeFileSync(join(place(world).worktree, created), 'new\n');
  }
);

Given('the worktree has a commit that was never pushed', (world) => {
  const { worktree } = place(world);
  writeFileSync(join(worktree, 'README.md'), 'second\n');
  git(worktree, 'commit', '--quiet', '-am', 'second');
});

function run(world: IdeWorld, node: string, ...more: string[]): void {
  const here = place(world);
  here.head = git(here.worktree, 'rev-parse', 'HEAD');
  const out = Bun.spawnSync(
    [
      'python3',
      '-B',
      guard,
      '--root',
      here.root,
      '--node',
      node,
      '--state',
      here.state,
      ...more,
    ],
    { env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }
  );
  expect(out.exitCode).toBe(0);
  here.log = out.stdout
    .toString()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

When(
  'the work-in-progress guard runs for the worker {string}',
  (world, node: string) => run(world, node)
);

Given(
  'the work-in-progress guard has run for the worker {string}',
  (world, node: string) => run(world, node)
);

When(
  'the work-in-progress guard runs again for the worker {string}',
  (world, node: string) => run(world, node)
);

When(
  'the work-in-progress guard runs for the worker {string} with a budget of {string} seconds',
  (world, node: string, seconds: string) =>
    run(world, node, '--budget', seconds)
);

When(
  'the work-in-progress guard runs {int} times with a budget of {string} seconds',
  (world, times: number, seconds: string) => {
    for (let n = 0; n < times; n++)
      run(world, 'worker-one', '--budget', seconds);
  }
);

Then('the remote holds {int} recovery refs', (world, count: number) => {
  expect(recovery(world)).toHaveLength(count);
});

Given('the worktree changes the file {string} again', (world, file: string) => {
  writeFileSync(join(place(world).worktree, file), 'changed again\n');
});

Given(
  'the remote holds a worktree of the branch {string} with a changed file',
  (world, branch: string) => {
    const { root, remote } = place(world);
    const worktree = join(root, 'project', branch);
    mkdirSync(worktree, { recursive: true });
    git(worktree, 'init', '--quiet', '-b', branch);
    writeFileSync(join(worktree, 'README.md'), 'first\n');
    git(worktree, 'add', 'README.md');
    git(worktree, 'commit', '--quiet', '-m', 'first');
    git(worktree, 'remote', 'add', 'origin', remote);
    git(worktree, 'push', '--quiet', '-u', 'origin', branch);
    writeFileSync(join(worktree, 'README.md'), 'changed\n');
  }
);

Then(
  'the guard skipped the worktree because it is {string}',
  (world, reason: string) => {
    const { worktree, log } = place(world);
    expect(
      log.find((line) => line.worktree === worktree && line.action === 'skip')
        ?.reason
    ).toBe(reason);
  }
);

Then(
  'the run left {int} of the {int} worktrees for the next run',
  (world, deferred: number, total: number) => {
    const summary = place(world).log.find((line) => line.event === 'run')!;
    expect(summary.deferred).toBe(deferred);
    expect(summary.worktrees).toBe(total);
  }
);

Then('the run reports its duration and peak memory', (world) => {
  const summary = place(world).log.find((line) => line.event === 'run')!;
  expect(typeof summary.seconds).toBe('number');
  expect(summary.peak_mib!).toBeGreaterThan(0);
});

const recovery = (world: IdeWorld): string[] =>
  git(
    place(world).remote,
    'for-each-ref',
    '--format=%(refname)',
    'refs/recovery'
  )
    .split('\n')
    .filter(Boolean);

Then('the remote holds {string}', (world, ref: string) => {
  expect(recovery(world)).toEqual([ref]);
});

Then('the remote holds no recovery ref', (world) => {
  expect(recovery(world)).toEqual([]);
});

Then(
  'that ref holds {string} as changed and {string}',
  (world, changed: string, created: string) => {
    const [ref] = recovery(world);
    const { remote } = place(world);
    expect(git(remote, 'show', `${ref}:${changed}`)).toBe('changed');
    expect(git(remote, 'show', `${ref}:${created}`)).toBe('new');
  }
);

Then(
  'the worktree still shows {string} as changed and {string} as new',
  (world, changed: string, created: string) => {
    expect(
      raw(place(world).worktree, 'status', '--porcelain')
        .split('\n')
        .filter(Boolean)
        .sort()
    ).toEqual([` M ${changed}`, `?? ${created}`].sort());
  }
);

Then('the branch {string} did not move', (world, branch: string) => {
  expect(git(place(world).worktree, 'rev-parse', branch)).toBe(
    place(world).head!
  );
});

Then(
  'the repository of the worktree holds the same {string}, for the disk GC',
  (world, ref: string) => {
    expect(git(place(world).worktree, 'rev-parse', ref)).toBe(
      git(place(world).remote, 'rev-parse', ref)
    );
  }
);

Then(
  'the remote holds {string} at the branch {string}',
  (world, ref: string, branch: string) => {
    expect(recovery(world)).toEqual([ref]);
    expect(git(place(world).remote, 'rev-parse', ref)).toBe(
      git(place(world).worktree, 'rev-parse', branch)
    );
  }
);

interface Task {
  name?: string;
  'ansible.builtin.copy'?: { dest: string; content: string };
  'ansible.builtin.systemd_service'?: { name: string; enabled: boolean };
}
const tasks = new WeakMap<IdeWorld, Task[]>();

When('the worker recovery tasks are read', (world) => {
  tasks.set(
    world,
    parse(
      readFileSync(join(ROOT, 'ansible/ubuntu/tasks/recovery.yml'), 'utf8')
    ) as Task[]
  );
});

Then(
  'they install the timer {string} that runs {string} every {string}',
  (world, timer: string, script: string, every: string) => {
    const all = tasks.get(world)!;
    const copy = (suffix: string) =>
      all.find((task) => task['ansible.builtin.copy']?.dest.endsWith(suffix))?.[
        'ansible.builtin.copy'
      ]?.content ?? '';
    expect(copy(timer)).toContain(`OnUnitActiveSec=${every}`);
    expect(copy(timer.replace('.timer', '.service'))).toContain(script);
    expect(
      all.some(
        (task) =>
          task['ansible.builtin.systemd_service']?.name === timer &&
          task['ansible.builtin.systemd_service'].enabled
      )
    ).toBe(true);
  }
);

Then(
  'the recovery timer waits a random delay of that policy, so it does not line up with the other timers',
  (world) => {
    const timer = tasks
      .get(world)!
      .find((task) =>
        task['ansible.builtin.copy']?.dest.endsWith(
          'personal-worker-wip-guard.timer'
        )
      )!['ansible.builtin.copy']!.content;
    expect(timer.split('\n')).toContain(
      'RandomizedDelaySec={{ resourceSafety.wipGuard.randomizedDelaySeconds }}'
    );
  }
);

Then(
  'the recovery service yields CPU and storage with these settings:',
  (world, table: DataTable) => {
    const service = tasks
      .get(world)!
      .find((task) =>
        task['ansible.builtin.copy']?.dest.endsWith(
          'personal-worker-wip-guard.service'
        )
      )!['ansible.builtin.copy']!.content;
    for (const [key, value] of table.raw())
      expect(service.split('\n')).toContain(`${key}=${value}`);
  }
);

Then(
  'the recovery service is bounded by the {string} policy, which allows:',
  (world, key: string, table: DataTable) => {
    const content = tasks
      .get(world)!
      .find((task) =>
        task['ansible.builtin.copy']?.dest.endsWith(
          'personal-worker-wip-guard.service'
        )
      )!['ansible.builtin.copy']!.content;
    const policy = JSON.parse(
      readFileSync(join(ROOT, 'ansible/ubuntu/policy.json'), 'utf8')
    ).resourceSafety[key];
    for (const [name, value] of table.raw())
      expect(policy[name!]).toBe(Number(value));
    // The unit names the policy, never a number of its own.
    for (const name of [
      'memoryHighMiB',
      'memoryMaxMiB',
      'tasks',
      'budgetSeconds',
    ])
      expect(content).toContain(`resourceSafety.${key}.${name}`);
  }
);

Then('the remote holds the recovery refs:', (world, table: DataTable) => {
  expect(recovery(world)).toEqual(
    table
      .raw()
      .map(([ref]) => ref!)
      .sort()
  );
});

Then(
  '{string} of the ref {string} holds {string}',
  (world, file: string, ref: string, content: string) => {
    expect(git(place(world).remote, 'show', `${ref}:${file}`)).toBe(content);
  }
);
