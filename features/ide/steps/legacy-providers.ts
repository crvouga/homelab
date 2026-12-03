import { expect } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { retireManagedProviders } from '../../../src/t3/retire-providers';
import { ide, type IdeWorld } from './world';

const { Given, When, Then } = ide;

const settingsPath = (world: IdeWorld): string =>
  join(world.t3Home, 'userdata/settings.json');
const settings = (world: IdeWorld): Record<string, unknown> =>
  JSON.parse(readFileSync(settingsPath(world), 'utf8')) as Record<
    string,
    unknown
  >;
const record = (world: IdeWorld): string =>
  join(world.t3Home, 'userdata/personal-managed.json');

Given('a T3 home whose settings hold:', (world, text: string) => {
  mkdirSync(join(world.t3Home, 'userdata'), { recursive: true });
  writeFileSync(
    settingsPath(world),
    JSON.stringify(JSON.parse(text), null, 2) + '\n'
  );
});

Given(
  'the fleet recorded the provider instance {string} as its own',
  (world, id: string) => {
    writeFileSync(
      record(world),
      JSON.stringify({
        version: 1,
        target: settingsPath(world),
        instances: [id],
      })
    );
  }
);

When('the legacy provider instances are retired', async (world) => {
  world.checks = [await retireManagedProviders(world.t3Home, true)];
});

When('the legacy provider instances are previewed', async (world) => {
  world.checks = [await retireManagedProviders(world.t3Home, false)];
});

Then("T3's settings hold:", (world, text: string) => {
  expect(settings(world)).toEqual(JSON.parse(text));
});

Then("T3's setting {string} is:", (world, key: string, text: string) => {
  expect(settings(world)[key]).toEqual(JSON.parse(text));
});

Then('the fleet no longer holds a record of provider instances', (world) => {
  expect(existsSync(record(world))).toBe(false);
});

Then('the fleet still holds a record of provider instances', (world) => {
  expect(existsSync(record(world))).toBe(true);
});
