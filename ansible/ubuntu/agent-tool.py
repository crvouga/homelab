#!/usr/bin/python3
"""Admit one shell tool into its own bounded scope; never cap the shared provider."""
import fcntl
import json
import os
import signal
from pathlib import Path
import subprocess
import sys
import time
import uuid


def available(root, proc):
    info = dict(line.split(':', 1) for line in (proc / 'meminfo').read_text().splitlines())
    headroom = int(info['MemAvailable'].split()[0]) * 1024
    # Include every ancestor, not just the aggregate agent budget.
    group = root
    while group != Path('/sys/fs') and group != group.parent:
        maximum = group / 'memory.max'
        if maximum.exists():
            value = maximum.read_text().strip()
            if value != 'max':
                headroom = min(headroom, int(value) - int((group / 'memory.current').read_text()))
        group = group.parent
    return max(0, headroom)


def limits(policy, capacity):
    mib = 1024 * 1024
    # Small supported workers need a smaller envelope, not a permanent refusal
    # because one default tool budget exceeds the whole agent slice.
    reserve = min(policy['reserveMiB'] * mib, capacity // 4)
    provider = min(policy.get('providerReserveMiB', 1024) * mib, capacity // 4)
    return min(policy['memoryMiB'] * mib, capacity - reserve - provider), reserve


def reserved(root, budget):
    # Empty scopes are no longer running. Reservations are the unused part of
    # each live tool's hard cap, so simultaneous launches cannot overcommit.
    total = 0
    for group in root.glob('homelab-tool-*.scope'):
        try:
            if 'populated 1' in (group / 'cgroup.events').read_text():
                maximum = (group / 'memory.max').read_text().strip()
                cap = int(maximum) if maximum != 'max' else budget
                total += max(0, cap - int((group / 'memory.current').read_text()))
        except FileNotFoundError:
            pass
    return total


def grant(policy, budget, reserve, headroom, reservations):
    # A shell's maximum is an upper bound, not its minimum working set. Keep
    # small inspection/recovery commands usable without overcommitting memory.
    mib = 1024 * 1024
    minimum = min(budget, policy.get('minimumMemoryMiB', 256) * mib)
    granted = min(budget, max(0, headroom - reservations - reserve))
    granted = granted // mib * mib
    return granted if granted >= minimum else 0


def cpu_limits(policy, cpus, agents):
    """The CPU quota of one tool scope, in percent of one CPU, and the number of
    parallel jobs a tool should start by default: the quota in cores shared by
    the agents that are running. Never below one CPU or one job."""
    quota = max(100, cpus * policy.get('agentCpu', {}).get('toolPercentOfCores', 25))
    return quota, max(1, (quota // 100) // max(1, agents))


def default_environment(env, jobs):
    """The tool settings an agent did not choose itself, from the job count.
    A value that is already set is the agent's and is never replaced. (A JVM
    sizes its heap from the memory cap of the scope, so none is set here.)"""
    out = dict(env)
    out.setdefault('TURBO_CONCURRENCY', str(jobs))
    out.setdefault('UV_THREADPOOL_SIZE', str(max(4, jobs)))
    if 'org.gradle.workers.max' not in out.get('GRADLE_OPTS', ''):
        out['GRADLE_OPTS'] = (out.get('GRADLE_OPTS', '') + ' -Dorg.gradle.workers.max=%d' % jobs).strip()
    return out


def heavy_functions(names):
    """Shell functions, exported through the environment, that send a known
    heavy tool through the worker-wide queue (heavy.py). Only the first word of
    a name is a function; a second word (`bun test`) limits it to that
    subcommand, several names of one tool (`cargo build`, `cargo test`) queue
    each of them, and the rest of the tool is run as it was. A name of the tool
    alone queues all of it."""
    subcommands = {}
    for name in names:
        words = name.split()
        chosen = subcommands.setdefault(words[0], [])
        if chosen is not None:
            subcommands[words[0]] = None if len(words) == 1 else chosen + [words[1]]
    functions = {}
    for tool, chosen in subcommands.items():
        queued = 'homelab-heavy %s "$@"' % tool
        if chosen is None:
            body = queued
        else:
            body = 'case "$1" in %s) %s;; *) command %s "$@";; esac' % ('|'.join(chosen), queued, tool)
        functions['BASH_FUNC_%s%%%%' % tool] = '() {  %s\n}' % body
    return functions


def oom_message(returncode, events, cap_mib, tool):
    """What the agent is told when a tool ended with SIGKILL: the cause when the
    scope's memory events say so, and what to do about it. None otherwise."""
    if returncode not in (137, -9):
        return None
    if events.get('oom_kill', 0) > 0:
        return ('AGENT_TOOL_OOM_KILLED: %s used more than its memory cap of %d MiB and the kernel killed it. '
                'Start fewer parallel jobs (TURBO_CONCURRENCY, gradle --max-workers, bun test --concurrency) '
                'and run it again; the cap is shared out by what other agents on the worker use.'
                % (tool, cap_mib))
    return ('AGENT_TOOL_KILLED: %s ended with SIGKILL. If memory was the cause, its cap was %d MiB; '
            'start fewer parallel jobs and run it again.'
            % (tool, cap_mib))


def tool_name(argv):
    """The program a shell command line starts, for a message and a record:
    the first word of the `-c` string, as a name and never with its arguments."""
    for at, argument in enumerate(argv[:-1]):
        if argument.startswith('-') and not argument.startswith('--') and 'c' in argument:
            words = argv[at + 1].split()
            return os.path.basename(words[0]) if words else 'the tool'
    return 'the tool'


def record_oom(kind, tool, cap_mib):
    """Leave a line the user and `worker:agent-oom` can read: when, what, how
    big. The command's arguments are never recorded."""
    state = Path(os.environ.get('XDG_STATE_HOME') or Path.home() / '.local/state') / 'personal'
    try:
        state.mkdir(parents=True, exist_ok=True)
        with (state / 'agent-oom.ndjson').open('a') as log:
            log.write(json.dumps(dict(t=int(time.time()), kind=kind, tool=tool, capMiB=cap_mib)) + '\n')
    except OSError:
        pass


def read_events(path):
    try:
        return {key: int(value) for key, value in
                (line.split() for line in path.read_text().splitlines() if line)}
    except (OSError, ValueError):
        return {}


def unisolated(argv, reason):
    """Run the command as it was asked, without a tool scope, and say why.
    Used only before a tool scope was asked for: a worker whose admission
    cannot be measured (a converge in progress, a user manager that does not
    answer) keeps its agents working instead of refusing every command. The
    agent slice's own limits still hold."""
    sys.stderr.write('AGENT_TOOL_UNISOLATED: %s; the command runs without a tool scope.\n' % reason)
    env = dict(os.environ)
    env.pop('BASH_ENV', None)
    os.execve('/bin/bash', ['/bin/bash', *argv], env)


def main():
    global STARTED
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())
    runtime = Path(os.environ['XDG_RUNTIME_DIR'])
    own = (Path('/proc/self/cgroup').read_text().strip().split('0::', 1)[1])
    prefix = own.split('/app-t3code-agents.slice/', 1)
    if len(prefix) != 2:
        unisolated(sys.argv[1:], 'the shell is outside the managed agent budget')
    root = Path('/sys/fs/cgroup' + prefix[0] + '/app-t3code-agents.slice')
    maximum = (root / 'memory.max').read_text().strip()
    if maximum == 'max':
        raise ValueError('agent slice is not bounded')
    budget, reserve = limits(policy, int(maximum))
    # Scope creation and the admission check form one worker-wide critical
    # section. Kernel hard caps enforce every granted reservation afterwards.
    with (runtime / 'homelab-tool-admission.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        requested = budget
        budget = grant(policy, requested, reserve, available(root, Path('/proc')),
                       reserved(root, requested))
        if budget == 0:
            sys.stderr.write('AGENT_TOOL_REFUSED: insufficient unreserved memory for a bounded shell job. Finish other jobs or move work to another worker, then retry.\n')
            return 75
        if budget < requested:
            sys.stderr.write('AGENT_TOOL_BUDGET: reduced memory cap to ' +
                             str(budget // (1024 * 1024)) + ' MiB; reduce build workers or retry later if this job exceeds it.\n')
        unit = 'homelab-tool-' + uuid.uuid4().hex + '.scope'
        env = dict(os.environ)
        env.pop('BASH_ENV', None)
        # T3 may start agents in a slice of their own under the agent slice.
        agents = sum(1 for _ in root.rglob('t3code-*.scope'))
        quota, jobs = cpu_limits(policy, len(os.sched_getaffinity(0)), agents)
        env = default_environment(env, jobs)
        env.update(heavy_functions(policy.get('heavy', {}).get('names', [])))
        child = subprocess.Popen([
            '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect',
            '--slice=app-t3code-agents.slice', '--unit=' + unit,
            # No MemoryHigh: above it the kernel throttles a tool that cannot
            # reclaim for hours instead of killing it, a hang the agent cannot
            # tell from work. At the cap it is killed and told why at once.
            '--property=MemoryMax=' + str(budget),
            '--property=CPUQuota=%d%%' % quota,
            '--property=MemorySwapMax=' + str(policy['swapMiB']) + 'M',
            '--property=OOMPolicy=stop', '--property=IOAccounting=yes',
            '--property=TimeoutStopSec=10s',
            '--', '/bin/bash', *sys.argv[1:]], env=env)
        STARTED = True
        def cancel(signum, _frame):
            subprocess.run(['/usr/bin/systemctl', '--user', 'stop', unit], check=False)
            child.wait()
            sys.exit(128 + signum)
        signal.signal(signal.SIGTERM, cancel)
        signal.signal(signal.SIGINT, cancel)
        deadline = time.monotonic() + 10
        while child.poll() is None:
            try:
                if 'populated 1' in (root / unit / 'cgroup.events').read_text():
                    break
            except FileNotFoundError:
                pass
            if time.monotonic() >= deadline:
                # Do not release admission while an unobserved job may start.
                subprocess.run(['/usr/bin/systemctl', '--user', 'stop', unit], check=False)
                child.terminate()
                child.wait()
                sys.stderr.write('AGENT_TOOL_REFUSED: tool scope startup was not observed.\n')
                return 75
            time.sleep(0.02)
    # Keep the scope's memory events while it runs: it is gone once it ends,
    # and they say whether the kernel killed the tool for its memory. wait()
    # returns the moment the tool ends, so a short command is not delayed.
    events = {}
    while True:
        try:
            code = child.wait(timeout=0.25)
            break
        except subprocess.TimeoutExpired:
            events = read_events(root / unit / 'memory.events') or events
    tool = tool_name(sys.argv[1:])
    message = oom_message(code, events, budget // (1024 * 1024), tool)
    if message:
        sys.stderr.write(message + '\n')
        record_oom(message.split(':', 1)[0], tool, budget // (1024 * 1024))
    return code


# Whether a tool scope was asked for. After that the command may already be
# running, so a failure is never answered by running it a second time.
STARTED = False


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError):
        if not STARTED:
            unisolated(sys.argv[1:], 'memory admission could not be measured (run homelab converge)')
        sys.stderr.write('AGENT_TOOL_REFUSED: memory admission could not be measured; run homelab converge.\n')
        sys.exit(75)
