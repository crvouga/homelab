import type { Check, Report } from '../types';
import { stableUrls } from './fleet-sync-output';

/** The human command answers what remains; the JSON contract retains all evidence. */
export function workerHealthText(
  report: Report,
  scope: { computers: number; excludedUnmanaged: string[] },
  dashboardUrl: string | null = null
): string {
  const lines = [
    `Fleet health: ${report.ok ? 'ready' : 'attention required'}`,
    `Scope: ${scope.computers} canonical workers; ${scope.excludedUnmanaged.length} other computers outside worker scope.`,
    `Dashboard: ${dashboardUrl ?? 'unavailable; see the dashboard checks below'}`,
  ];
  for (const node of report.nodes) {
    if (
      node.node === 'tailscale' &&
      node.checks.every((check) => check.status === 'pass')
    )
      continue;
    const gaps = node.checks.filter(
      (check) => check.required !== false && check.status !== 'pass'
    );
    const readiness = node.routeReadiness
      ? ` (route readiness: ${node.routeReadiness})`
      : '';
    lines.push(
      '',
      `${node.node}: ${gaps.length ? `${gaps.length} remaining` : 'ready'}${readiness}`
    );
    for (const check of node.checks.filter(
      (check) => check.result || gaps.includes(check)
    )) {
      lines.push(checkLine(check));
      if (check.remedy) lines.push(`    Next: ${check.remedy.action}`);
    }
  }
  lines.push('', 'Use --json for the full versioned evidence report.');
  return stableUrls(lines.join('\n'));
}

function checkLine(check: Check): string {
  const duration =
    check.durationMs === undefined || !check.result
      ? ''
      : ` (${check.durationMs} ms)`;
  return `  ${check.status.toUpperCase()} ${check.id}: ${check.summary}${duration}`;
}
