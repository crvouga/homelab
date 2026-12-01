import { expect } from 'bun:test';
import { chmod, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PACKAGE_ROOT } from '../../../src/package-info';
import { runAnsible } from '../../../src/platform/ansible';
import { lockedRunner } from '../../agents/support/ansible';
import { machines, temporary, type MachinesWorld } from './world';

const { Given, When, Then } = machines;
const states = new WeakMap<
  MachinesWorld,
  { root: string; ok?: boolean; detail?: string }
>();
Given(
  'a legacy monitoring fixture whose replacement is {string}',
  async (world, state: string) => {
    const root = await temporary(world, 'legacy-monitoring-');
    states.set(world, { root });
    await mkdir(join(root, 'Library/LaunchAgents'), { recursive: true });
    await writeFile(
      join(root, 'Library/LaunchAgents/dev.devfleet.beszel-agent.plist'),
      'legacy'
    );
    await writeFile(
      join(root, 'state.json'),
      JSON.stringify({ replacement: state, legacy: true, pid: 1234 })
    );
    await copyFile(
      join(import.meta.dir, '../support/launchctl.py'),
      join(root, 'launchctl')
    );
    await chmod(join(root, 'launchctl'), 0o700);
  }
);
When(
  'the monitoring migration play runs in mode {string}',
  async (world, mode: string) => {
    const state = states.get(world)!;
    const result = await runAnsible(
      lockedRunner(state.root),
      join(PACKAGE_ROOT, 'ansible/macos/legacy-monitoring.yml'),
      {
        input: JSON.stringify({
          migration_home: state.root,
          migration_launchctl: join(state.root, 'launchctl'),
        }),
        check: mode === 'preview',
        timeoutMs: 60_000,
      },
      join(state.root, 'run')
    );
    state.ok = result.ok;
    state.detail = result.stdout + result.stderr;
  }
);
Then(
  'the monitoring migration {string} and leaves the legacy job {string}',
  async (world, outcome: string, presence: string) => {
    const state = states.get(world)!;
    if (state.ok !== (outcome === 'passes')) throw new Error(state.detail);
    expect(state.ok).toBe(outcome === 'passes');
    const actual = JSON.parse(
      await readFile(join(state.root, 'state.json'), 'utf8')
    ) as { legacy: boolean };
    if (actual.legacy !== (presence === 'loaded'))
      throw new Error(state.detail);
    expect(actual.legacy).toBe(presence === 'loaded');
    const calls = await readFile(join(state.root, 'calls'), 'utf8');
    expect(
      calls
        .split('\n')
        .filter(Boolean)
        .every(
          (line) => line.startsWith('print ') || line.startsWith('bootout gui/')
        )
    ).toBe(true);
  }
);
