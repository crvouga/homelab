import { expect } from 'bun:test';
import { succeeded } from '../../support/commands';
import type { DataTable } from '../../support/gherkin';
import { machine } from './machine';
import { cli, outcome } from './world';

const { Given, Then } = cli;

Given(
  'the monitoring probe of {string} reports:',
  (world, id: string, output: string) => {
    machine(world).commands.answer(
      (command) =>
        command.includes(id) && command.at(-1) === 'sh -s -- dashboard',
      succeeded(output)
    );
  }
);

Given(
  'the watchdog of {string} reports these decisions:',
  (world, id: string, table: DataTable) => {
    const now = Math.floor(Date.now() / 1000);
    const lines = table.hashes().map((row) =>
      JSON.stringify({
        t: now - Number(row['seconds ago']),
        event: row['event'],
        cause: row['cause'],
      })
    );
    machine(world).commands.answer(
      (command) =>
        command.includes(id) &&
        (command.at(-1)?.includes('t3-watchdog.ndjson') ?? false),
      succeeded(lines.join('\n'))
    );
  }
);

Then('the HTML dashboard shows:', (world, table: DataTable) => {
  const html = outcome(world).text!;
  expect(html).toStartWith('<!doctype html>');
  const rows = [
    ...html.matchAll(
      /<tr><th scope="row">([^<]*)<\/th>((?:<td>[^<]*<\/td>)+)<\/tr>/g
    ),
  ].map(([, id, cells]) => [
    id,
    ...[...cells!.matchAll(/<td>([^<]*)<\/td>/g)].map(([, value]) => value),
  ]);
  expect(rows).toEqual(table.rows());
});

Then('the dashboard did not contact {string}', (world, id: string) => {
  expect(
    machine(world).commands.ran((command) => command.includes(id))
  ).toEqual([]);
});
