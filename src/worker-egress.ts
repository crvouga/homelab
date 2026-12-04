import type { Check, Runner } from './types';

export interface DefaultRoute {
  dev: string;
  via?: string;
  metric: number;
}

const id = 'worker:egress';
const DNS_PROBE_HOST = 'github.com';
const HTTPS_PROBE_URL = 'https://github.com';
const IP_PROBE_URL = 'https://1.1.1.1';
const MAX_ALTERNATES = 3;

const IP_LINE =
  /^(?:[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[0-9a-fA-F:]+:[0-9a-fA-F:]*)\s/m;

/** Parse `ip -4 route show default` lines, sorted by ascending metric and
 * deduplicated per device (keeping the lowest metric per interface). */
export function parseDefaultRoutes(stdout: string): DefaultRoute[] {
  const parsed: DefaultRoute[] = [];
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('default ')) continue;
    const dev = /\bdev\s+([A-Za-z0-9._:@-]+)/.exec(line)?.[1];
    if (!dev) continue;
    const via = /\bvia\s+([0-9]{1,3}(?:\.[0-9]{1,3}){3})\b/.exec(line)?.[1];
    const metricRaw = /\bmetric\s+(\d+)\b/.exec(line)?.[1];
    const metric = metricRaw !== undefined ? Number(metricRaw) : 0;
    parsed.push({
      dev,
      ...(via ? { via } : {}),
      metric: Number.isSafeInteger(metric) ? metric : 0,
    });
  }
  parsed.sort((a, b) => a.metric - b.metric);
  const seen = new Set<string>();
  return parsed.filter((route) => {
    if (seen.has(route.dev)) return false;
    seen.add(route.dev);
    return true;
  });
}

async function probeHttps(
  run: Runner,
  url: string,
  iface?: string
): Promise<boolean> {
  const argv = [
    'curl',
    '--disable',
    '--silent',
    '--noproxy',
    '*',
    ...(iface ? ['--interface', iface] : []),
    '--max-time',
    '5',
    '--head',
    '--output',
    '/dev/null',
    '--write-out',
    '%{http_code}',
    url,
  ];
  const result = await run(argv, { timeoutMs: 8_000 });
  return result.ok && /^[23]\d\d$/.test(result.stdout.trim());
}

function describeRoute(route: DefaultRoute): string {
  const gateway = route.via ? `, via ${route.via}` : '';
  return `${route.dev} (metric ${route.metric}${gateway})`;
}

function blackholed(
  primary: DefaultRoute,
  working: readonly DefaultRoute[]
): Check {
  const altList = working
    .map((alt) => `${alt.dev} (metric ${alt.metric})`)
    .join(', ');
  const firstAlt = working[0]!;
  const gateway = primary.via
    ? ` and its upstream gateway (${primary.via})`
    : '';
  return {
    id,
    status: 'fail',
    summary: `WORKER_DEFAULT_ROUTE_BLACKHOLED: active default route ${describeRoute(primary)} cannot reach the internet while alternate route ${altList} can.`,
    remedy: {
      action: `Inspect ${primary.dev} (metric ${primary.metric})${gateway}: it outranks ${altList} but cannot reach the internet. Raise ${primary.dev}'s route metric above ${firstAlt.metric} or disable the dead interface, then rerun homelab check --workers.`,
    },
  };
}

function dnsFailed(primary?: DefaultRoute): Check {
  const route = primary
    ? ` over the active default route ${describeRoute(primary)}`
    : '';
  const target = primary
    ? `${primary.dev} (metric ${primary.metric})`
    : 'the worker';
  return {
    id,
    status: 'fail',
    summary: `WORKER_DNS_FAILED: outbound IP reachability works, but DNS resolution failed${route}.`,
    remedy: {
      action: `Inspect DNS resolution (resolvectl status) on ${target}, then rerun homelab check --workers.`,
    },
  };
}

function unreachable(dnsOk: boolean, primary?: DefaultRoute): Check {
  const suffix = dnsOk ? '' : ' and DNS';
  const route = primary
    ? ` over the active default route ${describeRoute(primary)}`
    : '';
  const target = primary ? ` on ${describeRoute(primary)}` : '';
  return {
    id,
    status: 'fail',
    summary: `WORKER_EGRESS_UNREACHABLE: outbound HTTPS${suffix} failed${route}.`,
    remedy: {
      action: `Inspect the active default route${target} and upstream gateway connectivity, then rerun homelab check --workers.`,
    },
  };
}

async function diagnoseFailure(
  run: Runner,
  routes: readonly DefaultRoute[],
  dnsOk: boolean,
  httpsOk: boolean
): Promise<Check> {
  const primary = routes[0];
  if (primary && routes.length > 1) {
    const alternates = routes.slice(1, 1 + MAX_ALTERNATES);
    const [primaryIpOk, ...altOk] = await Promise.all([
      probeHttps(run, IP_PROBE_URL, primary.dev),
      ...alternates.map((alt) => probeHttps(run, IP_PROBE_URL, alt.dev)),
    ]);
    const working = alternates.filter((_, index) => altOk[index]);
    if (!primaryIpOk && working.length > 0) return blackholed(primary, working);
    if (!dnsOk && (httpsOk || primaryIpOk)) return dnsFailed(primary);
    return unreachable(dnsOk, primary);
  }
  if (!dnsOk && (httpsOk || (await probeHttps(run, IP_PROBE_URL))))
    return dnsFailed(primary);
  return unreachable(dnsOk, primary);
}

/** Verify outbound internet reachability and DNS resolution over the active
 * default route. On multi-homed workers, when the highest-priority default
 * route fails outbound reachability while an alternate default-route interface
 * succeeds, report WORKER_DEFAULT_ROUTE_BLACKHOLED naming the offending
 * interface and metric. */
export async function workerEgressCheck(run: Runner): Promise<Check> {
  const [routeResult, dnsResult, httpsOk] = await Promise.all([
    run(['/usr/sbin/ip', '-4', 'route', 'show', 'default'], {
      timeoutMs: 5_000,
    }),
    run(['getent', 'ahosts', DNS_PROBE_HOST], { timeoutMs: 5_000 }),
    probeHttps(run, HTTPS_PROBE_URL),
  ]);

  const routes = routeResult.ok ? parseDefaultRoutes(routeResult.stdout) : [];
  if (routeResult.ok && routes.length === 0)
    return {
      id,
      status: 'fail',
      summary:
        'WORKER_DEFAULT_ROUTE_MISSING: no IPv4 default route is configured on the worker.',
      remedy: {
        action:
          'Restore a working default route on the worker network interface, then rerun homelab check --workers.',
      },
    };

  const primary = routes[0];
  const dnsOk = dnsResult.ok && IP_LINE.test(dnsResult.stdout);
  if (dnsOk && httpsOk)
    return {
      id,
      status: 'pass',
      summary: primary
        ? `Outbound internet and DNS work over the active default route ${describeRoute(primary)}.`
        : 'Outbound internet and DNS work.',
    };

  return diagnoseFailure(run, routes, dnsOk, httpsOk);
}
