import { expect } from 'bun:test';
import {
  hostFixtureProblem,
  vmContainerArguments,
  type VmHost,
} from '../../ansible/ubuntu/tests/fixture';
import type { DataTable } from '../support/gherkin';
import { rules, type RulesWorld } from './steps';

const { Given, When, Then } = rules;
interface Setup {
  host?: VmHost;
  input?: Parameters<typeof vmContainerArguments>[0];
  problem?: string | undefined;
  arguments?: string[];
}
const setups = new WeakMap<RulesWorld, Setup>();
const setup = (world: RulesWorld): Setup => {
  const found = setups.get(world);
  if (!found) throw new Error('No VM setup was specified.');
  return found;
};
const values = (table: DataTable): Record<string, string> =>
  Object.fromEntries(table.raw().map(([key, value]) => [key!, value!]));

Given('the VM host has these properties:', (world, table: DataTable) => {
  const row = values(table);
  setups.set(world, {
    host: {
      platform: row['platform']!,
      architecture: row['architecture']!,
      bun: row['bun']!,
      pinnedBun: row['pinnedBun']!,
      docker: row['docker'] === 'true',
      git: row['git'] === 'true',
      kvm: row['kvm'] === 'true',
    },
  });
});
When('the VM host setup is checked', (world) => {
  setup(world).problem = hostFixtureProblem(setup(world).host!);
});
Then('the VM setup problem is {string}', (world, problem: string) => {
  expect(setup(world).problem ?? 'none').toBe(problem);
});
Given('the VM has these frozen inputs:', (world, table: DataTable) => {
  const row = values(table);
  const mode = row['mode'];
  if (mode !== 'baseline' && mode !== 'bootstrap')
    throw new Error('Specify a VM mode.');
  setups.set(world, {
    input: {
      workspace: row['workspace']!,
      artifacts: row['artifacts']!,
      verification: row['verification']!,
      image: row['image']!,
      mode,
      ...(row['soakSeconds']
        ? { soakSeconds: Number(row['soakSeconds']) }
        : {}),
    },
  });
});
When('the VM container command is prepared', (world) => {
  setup(world).arguments = vmContainerArguments(setup(world).input!);
});
Then('the VM container arguments are:', (world, table: DataTable) => {
  expect(setup(world).arguments).toEqual(table.list());
});
