import { readFile } from 'node:fs/promises';
import { sshArgs } from './ssh';
import type { Check, FleetNode, Runner } from './types';

function uplinkCheck(report: string): Check {
  const id = 'worker:outbound-route';
  if (report === 'pass') {
    return {
      id,
      status: 'pass',
      result: 'pass',
      summary: 'The worker reached public HTTPS over its selected route.',
    };
  }
  const match =
    /^fail(?: ([a-zA-Z0-9_.-]{1,15}) (\d{1,10})(?: ([a-zA-Z0-9_.-]{1,15}) (\d{1,10}))?)?$/.exec(
      report
    );
  if (!match)
    return {
      id,
      status: 'skip',
      result: 'unavailable',
      summary: 'Worker outbound route could not be measured.',
      remedy: {
        action:
          'Check unattended SSH, iproute2, Python and curl on the worker.',
      },
    };
  const [, primary, metric, alternate, otherMetric] = match;
  return {
    id,
    required: false,
    status: 'warn',
    result: 'fail',
    summary:
      'The worker could not reach public HTTPS' +
      (primary
        ? ` over ${primary} (metric ${metric}).`
        : ' over its selected route.') +
      (alternate
        ? ` The same request succeeded over ${alternate} (metric ${otherMetric}).`
        : ''),
    remedy: {
      action: primary
        ? `Check the upstream link on ${primary} (metric ${metric}) and the worker’s default route priorities.`
        : 'Check the worker’s default routes and outbound HTTPS access to Cloudflare’s public resolver.',
    },
  };
}

type Worker = Pick<FleetNode, 'id' | 'ssh'>;

async function observe(
  worker: Worker,
  run: Runner,
  probe: { command: string; input?: () => Promise<string> },
  evaluate: (report: string) => Check
): Promise<Check> {
  const start = performance.now();
  let report = '';
  try {
    const response = await run(
      [...sshArgs(worker, { readOnly: true }), probe.command],
      {
        ...(probe.input ? { input: await probe.input() } : {}),
        timeoutMs: 10_000,
      }
    );
    if (response.ok) report = response.stdout.trim();
  } catch {
    // The worker could not return a measurement.
  }
  return {
    ...evaluate(report),
    durationMs: Math.round(performance.now() - start),
  };
}

export function workerUplink(worker: Worker, run: Runner) {
  return observe(
    worker,
    run,
    {
      command: 'python3 - worker-uplink',
      input: () =>
        readFile(new URL('./worker-uplink.py', import.meta.url), 'utf8'),
    },
    uplinkCheck
  );
}

export function workerDns(worker: Worker, run: Runner) {
  return observe(
    worker,
    run,
    {
      command:
        'if timeout 4 getent ahosts registry.npmjs.org >/dev/null; then printf resolved; else printf unresolved; fi',
    },
    (report) => {
      const id = 'worker:outbound-dns';
      if (report === 'resolved')
        return {
          id,
          status: 'pass',
          result: 'pass',
          summary: 'The worker resolved the npm registry.',
        };
      const attempted = report === 'unresolved';
      return {
        id,
        required: false,
        status: attempted ? 'warn' : 'skip',
        result: attempted ? 'fail' : 'unavailable',
        summary: attempted
          ? 'The worker could not resolve the npm registry.'
          : 'Worker DNS resolution could not be measured.',
        remedy: {
          action: attempted
            ? 'Check the worker’s configured DNS servers and their upstream connectivity.'
            : 'Check unattended SSH access to the worker.',
        },
      };
    }
  );
}
