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


def main():
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())
    runtime = Path(os.environ['XDG_RUNTIME_DIR'])
    own = (Path('/proc/self/cgroup').read_text().strip().split('0::', 1)[1])
    prefix = own.split('/app-t3code-agents.slice/', 1)
    if len(prefix) != 2:
        sys.stderr.write('AGENT_TOOL_REFUSED: shell tool is outside the managed agent budget; run homelab converge.\n')
        return 75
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
        child = subprocess.Popen([
            '/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect',
            '--slice=app-t3code-agents.slice', '--unit=' + unit,
            '--property=MemoryMax=' + str(budget),
            '--property=MemorySwapMax=' + str(policy['swapMiB']) + 'M',
            '--property=OOMPolicy=stop', '--property=IOAccounting=yes',
            '--property=TimeoutStopSec=10s',
            '--', '/bin/bash', *sys.argv[1:]], env=env)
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
    return child.wait()


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, KeyError):
        sys.stderr.write('AGENT_TOOL_REFUSED: memory admission could not be measured; run homelab converge.\n')
        sys.exit(75)
