import { readFile } from 'node:fs/promises';
import policy from '../../ansible/ubuntu/policy.json';
import type { MachineDefinition } from '../definition';
import { parseProbe } from '../machine-health';
import { PACKAGE_ROOT } from '../package-info';
import { restartsIn24Hours, T3_WATCHDOG_LOG } from '../platform/t3-service';
import { mapBounded } from '../report';
import { sshArgs } from '../ssh';
import type { FleetNode, Runner } from '../types';

const watchdogTail = `tail -n ${policy.t3Service.watchdogLogLines} "$HOME/${T3_WATCHDOG_LOG}"`;
const restartLimit = policy.t3Stability.maxRestarts24h;

export async function workerDashboard(
  workers: Pick<MachineDefinition, 'id'>[],
  nodes: FleetNode[],
  {
    parked,
    run,
    timeoutMs,
  }: {
    parked: Record<string, string>;
    run: Runner;
    timeoutMs: number;
  }
) {
  const probe = await readFile(
    `${PACKAGE_ROOT}/ansible/net/remote-probe.sh`,
    'utf8'
  );
  const rows = await mapBounded(workers, async ({ id }) => {
    const unavailable = {
      id,
      cpuLoad: null,
      memoryAvailablePct: null,
      cpuPsiAvg10Pct: null,
      t3Restarts24h: null,
    };
    if (parked[id]) return { ...unavailable, status: 'Parked' };
    const node = nodes.find((entry) => entry.id === id);
    if (!node) return { ...unavailable, status: 'Not enrolled' };

    const ssh = sshArgs(node);
    const [health, log] = await Promise.all([
      run([...ssh, 'sh -s -- dashboard'], { input: probe, timeoutMs }),
      run([...ssh, watchdogTail], { timeoutMs }),
    ]);
    const { load, memFreePct, cpuPressure } = parseProbe(
      health.ok ? health.stdout : ''
    );
    const t3Restarts24h = log.ok
      ? restartsIn24Hours(log.stdout, Date.now())
      : null;
    return {
      id,
      status:
        t3Restarts24h !== null && t3Restarts24h > restartLimit
          ? 'Degraded'
          : health.ok || log.ok
            ? 'Reached'
            : 'Unavailable',
      cpuLoad: load ?? null,
      memoryAvailablePct: memFreePct ?? null,
      cpuPsiAvg10Pct: cpuPressure ?? null,
      t3Restarts24h,
    };
  });
  const sampledAt = new Date().toISOString();
  const cell = (value: number | null, suffix = '') =>
    value === null ? 'Unavailable' : `${value}${suffix}`;
  const body = rows.map(
    (row) =>
      `<tr><th scope="row">${escapeHtml(row.id)}</th><td>${row.status}</td><td>${cell(row.cpuLoad)}</td><td>${cell(row.memoryAvailablePct, '%')}</td><td>${cell(row.cpuPsiAvg10Pct, '%')}</td><td>${cell(row.t3Restarts24h)}</td></tr>`
  );
  return {
    exitCode: 0,
    data: { version: 1, sampledAt, workers: rows },
    text: `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>Worker monitoring</title>
<style>
  :root { color-scheme: light dark; font: 1rem system-ui, sans-serif; }
  body { margin: 2rem auto; max-width: 72rem; padding: 0 1rem; }
  .measurements { overflow-x: auto; }
  table { width: 100%; border-collapse: collapse; }
  th, td { padding: .65rem; border-bottom: 1px solid GrayText; text-align: left; }
  td { font-variant-numeric: tabular-nums; }
</style>
<h1>Worker monitoring</h1>
<p>Snapshot completed <time datetime="${sampledAt}">${sampledAt}</time>.</p>
<div class="measurements"><table>
<thead><tr><th scope="col">Worker</th><th scope="col">Status</th><th scope="col">CPU load (1 min)</th><th scope="col">Available memory</th><th scope="col">CPU PSI (10 s)</th><th scope="col">T3 restarts (24 h)</th></tr></thead>
<tbody>${body.join('\n')}</tbody>
</table></div>
<p>Counts are watchdog restarts after T3 stopped responding. More than ${restartLimit} in 24 hours marks a worker degraded.</p>
</html>`,
  };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}
