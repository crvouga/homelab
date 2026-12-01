import { expect } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ubuntuBaseline } from '../../../src/platform/ubuntu-baseline';
import { machines, temporary } from './world';

const { Given, When, Then } = machines;
Given('a fresh Ubuntu baseline fixture', async (world) => {
  world.directory = await temporary(world, 'ubuntu-baseline-');
  world.playbook = join(world.directory, 'baseline.yml');
  await writeFile(world.playbook, '- hosts: localhost\n');
});
When('the Ubuntu baseline is applied', async (world) => {
  const result = await ubuntuBaseline(
    world.run,
    world.playbook,
    { cwd: world.directory, input: '{}' },
    {
      name: 'ubuntu-baseline',
      sources: [world.playbook],
      directory: join(world.directory, 'receipts'),
      scratch: join(world.directory, 'scratch'),
      force: true,
      verify: async () => true,
    }
  );
  world.checks = result.checks;
});
Then(
  'the baseline command has a deadline of {int} milliseconds',
  (world, budget: number) => {
    expect(world.commands.calls).toHaveLength(1);
    expect(world.commands.calls[0]!.options?.timeoutMs).toBe(budget);
  }
);
Then('the baseline report contains no {string}', (world, text: string) => {
  expect(JSON.stringify(world.checks)).not.toContain(text);
});
