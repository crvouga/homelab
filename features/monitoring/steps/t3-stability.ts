import { expect } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import policy from '../../../ansible/ubuntu/policy.json';
import { monitoring, type MonitoringWorld } from './world';

const results = new WeakMap<
  MonitoringWorld,
  { exitCode: number; stdout: string }
>();
const { When, Then } = monitoring;

When(
  'the stability service reads {int} recent unresponsive restarts, {int} older unresponsive restarts, {int} recent planned restarts and {int} slow probes out of {int}',
  async (
    world,
    recent: number,
    older: number,
    planned: number,
    slow: number,
    probes: number
  ) => {
    const dir = await mkdtemp(join(tmpdir(), 't3-stability-'));
    world.defer(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, 'watchdog.ndjson');
    const now = Math.floor(Date.now() / 1000);
    const records = [
      ...Array.from({ length: older }, () => ({
        t: now - 90_000,
        event: 'restarted',
        cause: 'unresponsive',
      })),
      ...Array.from({ length: planned }, () => ({
        t: now - 1800,
        event: 'restarted',
        cause: 'planned',
      })),
      ...Array.from({ length: recent }, () => ({
        t: now - 1800,
        event: 'restarted',
        cause: 'unresponsive',
      })),
      ...Array.from({ length: probes }, (_, index) => ({
        t: now - 60,
        event: 'probe',
        ok: true,
        ms:
          index < slow
            ? policy.t3Stability.slowProbeMs + 1
            : policy.t3Stability.slowProbeMs,
      })),
    ];
    await writeFile(
      path,
      records.map((record) => JSON.stringify(record)).join('\n')
    );
    const limits = policy.t3Stability;
    const process = Bun.spawn([
      'python3',
      '-I',
      '-B',
      join(import.meta.dir, '../../../ansible/ubuntu/t3-stability.py'),
      path,
      ...[
        policy.t3Service.watchdogLogLines,
        limits.maxRestarts24h,
        limits.slowProbeMs,
        limits.slowProbeFraction,
        limits.minProbes,
      ].map(String),
    ]);
    const [exitCode, stdout] = await Promise.all([
      process.exited,
      new Response(process.stdout).text(),
    ]);
    results.set(world, { exitCode, stdout });
  }
);

Then(
  'the stability measurement exits with status {int}',
  (world, status: number) => {
    expect(results.get(world)?.exitCode).toBe(status);
  }
);

Then('the stability measurement reports {string}', (world, report: string) => {
  expect(results.get(world)?.stdout).toContain(report);
});
