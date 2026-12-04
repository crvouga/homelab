import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { machines } from './world';

const { Then } = machines;

const UBUNTU = resolve(import.meta.dir, '../../../ansible/ubuntu');

interface Task {
  name?: string;
  'ansible.builtin.copy'?: { dest: string; content?: string };
  loop?: unknown;
}

/** The text a resources.yml task writes to the file that ends with `suffix`. */
function written(suffix: string): string {
  const tasks = parse(
    readFileSync(join(UBUNTU, 'tasks/resources.yml'), 'utf8')
  ) as Task[];
  const content = tasks.find((task) =>
    task['ansible.builtin.copy']?.dest.endsWith(suffix)
  )?.['ansible.builtin.copy']?.content;
  if (!content) throw new Error(`resources.yml writes no ${suffix}`);
  return content;
}

const policy = (): Record<string, unknown> =>
  (
    JSON.parse(readFileSync(join(UBUNTU, 'policy.json'), 'utf8')) as {
      resourceSafety: Record<string, unknown>;
    }
  ).resourceSafety;

const percent = (value: unknown): number =>
  Number(/^(\d+)%$/.exec(String(value))?.[1]);

Then(
  'an agent scope is slowed at memory.high below the memory.max where the kernel kills it',
  () => {
    const lines = written('t3code-.scope.d/60-personal-fleet.conf').split('\n');
    const high = lines.indexOf(
      'MemoryHigh={{ resourceSafety.agentMemoryHigh }}'
    );
    const max = lines.indexOf('MemoryMax={{ resourceSafety.agentMemoryMax }}');
    expect(high).toBeGreaterThanOrEqual(0);
    expect(max).toBeGreaterThan(high);
    expect(percent(policy()['agentMemoryHigh'])).toBeLessThan(
      percent(policy()['agentMemoryMax'])
    );
  }
);

Then('the per-user task cap sits above the agent slices', () => {
  const slice = policy()['agentSlice'] as {
    tasks: number;
    userTasksMax: number;
    highPercent: number;
    maxPercent: number;
    threadHighPercent: number;
    threadMaxPercent: number;
  };
  expect(slice.userTasksMax).toBeGreaterThan(slice.tasks);
  expect(slice.threadHighPercent).toBeLessThan(slice.highPercent);
  expect(slice.threadMaxPercent).toBeLessThanOrEqual(slice.maxPercent);
  const tasks = parse(
    readFileSync(join(UBUNTU, 'tasks/resources.yml'), 'utf8')
  ) as { loop?: { dest?: string; content?: string }[] }[];
  const dropIns = tasks.flatMap((task) =>
    Array.isArray(task.loop) ? task.loop : []
  );
  const generic = dropIns.find(
    (entry) =>
      entry?.dest === '/etc/systemd/system/user-.slice.d/60-personal-fleet.conf'
  );
  const specific = dropIns.find(
    (entry) =>
      entry?.dest ===
      '/etc/systemd/system/user-{{ development_uid }}.slice.d/60-personal-fleet.conf'
  );
  expect(generic?.content).toContain(
    'TasksMax={{ resourceSafety.agentSlice.userTasksMax }}'
  );
  expect(specific?.content).toContain('MemoryLow={{ sizing.t3ReservedMiB }}M');
  expect(specific?.content).toContain(
    'TasksMax={{ resourceSafety.agentSlice.userTasksMax }}'
  );
  const play = readFileSync(join(UBUNTU, 'tasks/resources.yml'), 'utf8');
  expect(play).toContain(
    '/etc/systemd/system.control/user-{{ development_uid }}.slice.d/50-TasksMax.conf'
  );
  expect(play).toContain(
    '/etc/systemd/system.control/user-{{ development_uid }}.slice.d/50-TasksMaxScale.conf'
  );
});

Then(
  'the scopes of detached builds are slowed and bounded the same way',
  () => {
    const lines = written(
      'run-.{{ item | lower }}.d/60-personal-fleet.conf'
    ).split('\n');
    expect(lines).toContain('MemoryHigh={{ resourceSafety.agentMemoryHigh }}');
    expect(lines.some((line) => line.startsWith('CPUQuota='))).toBe(true);
  }
);

Then(
  'every agent scope has a CPU quota sized from the cores of the worker',
  () => {
    const quota = written('t3code-.scope.d/60-personal-fleet.conf')
      .split('\n')
      .find((line) => line.startsWith('CPUQuota='));
    expect(quota).toContain('worker_size.cpus');
    expect(quota).toContain('resourceSafety.agentCpu.scopePercentOfCores');
    expect(quota).toContain('resourceSafety.agentCpu.minScopeCpus');
  }
);

Then('the tool wrapper bounds each tool by memory.high and a CPU quota', () => {
  const tool = readFileSync(join(UBUNTU, 'agent-tool.py'), 'utf8');
  expect(tool).toContain("'--property=MemoryHigh=' + str(high)");
  expect(tool).toContain("'--property=CPUQuota=%d%%' % quota");
});
