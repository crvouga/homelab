import type { Check, Runner } from '../types';

/** Where the shell tool wrapper (`ansible/ubuntu/agent-tool.py`) appends a
 * line each time it tells an agent that a tool was killed. */
export const AGENT_OOM_LOG = '.local/state/personal/agent-oom.ndjson';

const SCOPE =
  /oom_memcg=[^,\s]*\/(?:t3code-[^/,\s]*|homelab-tool-[^/,\s]*)\.scope\b/;

/** The programs the kernel killed inside agent scopes in the last 24 hours,
 * from its OOM lines about a memory cgroup (`CONSTRAINT_MEMCG`): the machine
 * as a whole had memory left, the scope did not. Only the program name of
 * the victim is read, never its arguments. `undefined` when the journal
 * cannot be read. */
export async function scopeOomKills(
  run: Runner
): Promise<string[] | undefined> {
  const kernel = await run([
    'sudo',
    '-n',
    'journalctl',
    '--quiet',
    '--dmesg',
    '--since=24 hours ago',
    '--output=cat',
    '--grep=oom-kill:',
  ]);
  // journalctl exits 1 when --grep found nothing.
  if (!kernel.ok && (kernel.stderr.trim() || kernel.reason !== 'exit'))
    return undefined;
  return kernel.stdout
    .split('\n')
    .filter((line) => /CONSTRAINT_MEMCG/.test(line) && SCOPE.test(line))
    .map((line) => /\btask=([^,\s]+),/.exec(line)?.[1] ?? 'unknown');
}

/** How many tool runs the wrapper told an agent about, in the last 24 hours. */
async function reportedKills(
  run: Runner,
  home: string,
  now: number
): Promise<number> {
  const logged = await run(['tail', '-n', '500', `${home}/${AGENT_OOM_LOG}`]);
  if (!logged.ok) return 0;
  const since = now / 1000 - 86_400;
  let count = 0;
  for (const line of logged.stdout.split('\n')) {
    try {
      const record = JSON.parse(line) as { t?: number };
      if (typeof record.t === 'number' && record.t >= since) count++;
    } catch {
      /* A line cut by the bound of the log. */
    }
  }
  return count;
}

const top = (names: string[]): string =>
  Object.entries(
    names.reduce<Record<string, number>>(
      (all, name) => ({ ...all, [name]: (all[name] ?? 0) + 1 }),
      {}
    )
  )
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([name, count]) => `${name}: ${count}`)
    .join(', ');

/** An agent whose tool is killed for memory sees a killed build and no
 * reason, and may retry in a loop. The wrapper now says why when it can and
 * logs it; this reports what the kernel killed inside agent scopes, which is
 * the same event seen from the machine. */
export async function agentOomCheck(
  run: Runner,
  home: string,
  now: number = Date.now()
): Promise<Check> {
  const id = 'worker:agent-oom';
  const kills = await scopeOomKills(run);
  if (!kills)
    return {
      id,
      status: 'warn',
      summary: 'Recent memory kills inside agent scopes could not be read.',
    };
  const reported = await reportedKills(run, home, now);
  if (!kills.length && !reported)
    return {
      id,
      status: 'pass',
      summary:
        'The kernel killed no process inside an agent scope in the last 24 hours.',
    };
  return {
    id,
    status: 'warn',
    summary: `AGENT_OOM_KILLS: the kernel killed ${kills.length} processes inside agent scopes in the last 24 hours${kills.length ? ` (${top(kills)})` : ''}; agents were told the reason for ${reported} killed tools.`,
    remedy: {
      action:
        'A scope reached its memory cap although the worker as a whole had memory left. Heavy tools are slowed at memory.high before they are killed at memory.max. Run fewer builds at once on this worker (homelab-heavy queues them), lower their parallelism (TURBO_CONCURRENCY, gradle --max-workers), or move the work to a larger worker.',
    },
  };
}
