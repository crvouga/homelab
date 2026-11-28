import { expect } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse, stringify } from 'yaml';
import policy from '../../../ansible/ubuntu/policy.json';
import { ansibleCommand } from '../../../src/platform/ansible';
import { runCommand } from '../../../src/runner';
import type { CommandResult } from '../../../src/types';
import { machines, temporary, type MachinesWorld } from './world';

const { When, Then } = machines;
const selections = new WeakMap<MachinesWorld, CommandResult>();

When(
  'the physical worker selects firmware setting {string} from {string} to {string} in {word} mode',
  async (
    world,
    name: string,
    current: string,
    wanted: string,
    mode: string
  ) => {
    const root = resolve(import.meta.dir, '../../..');
    const tasks = parse(
      readFileSync(join(root, 'ansible/ubuntu/tasks/power.yml'), 'utf8')
    ) as Record<string, unknown>[];
    const selector = tasks.find((task) =>
      String(task['name']).startsWith('Select the restore')
    );
    expect(selector).toBeDefined();
    const scratch = await temporary(world, 'power-play-');
    const play = join(scratch, 'play.yml');
    writeFileSync(
      play,
      stringify([
        {
          hosts: 'localhost',
          connection: 'local',
          gather_facts: false,
          vars: {
            powerLossRecovery: policy.powerLossRecovery,
            firmware_settings: {
              rc: 0,
              stdout: JSON.stringify({
                BiosSettings: [
                  {
                    Name: name,
                    BiosSettingPossibleValues: [current, wanted],
                    BiosSettingCurrentValue: current,
                  },
                ],
              }),
            },
            expected_selection: { name, value: wanted },
          },
          tasks: [
            selector,
            {
              'ansible.builtin.assert': {
                that: [
                  '(power_loss_selection.stdout | from_json) == expected_selection',
                  'not power_loss_selection.changed',
                ],
              },
            },
          ],
        },
      ])
    );
    expect(['check', 'apply']).toContain(mode);
    const result = await runCommand(
      [
        ...ansibleCommand('darwin', root),
        play,
        ...(mode === 'check' ? ['--check'] : []),
      ],
      {
        timeoutMs: 60_000,
        env: {
          ANSIBLE_HOME: join(scratch, 'ansible'),
          ANSIBLE_LOCAL_TEMP: join(scratch, 'tmp'),
          ANSIBLE_NOCOLOR: '1',
        },
      }
    );
    selections.set(world, result);
  }
);

Then('firmware selection succeeds without changing the machine', (world) => {
  const result = selections.get(world);
  expect(result).toBeDefined();
  expect(result!.stdout + result!.stderr).toContain('failed=0');
  expect(result!.ok).toBe(true);
});
