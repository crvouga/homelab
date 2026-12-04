#!/usr/bin/python3
"""Keep a bounded, private record of worker pressure, without recording argv or log messages."""

import itertools
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

CGROUP = Path('/sys/fs/cgroup')
LIMIT_FILES = (
    'cgroup.controllers', 'cgroup.subtree_control', 'memory.current', 'memory.low',
    'memory.high', 'memory.max', 'memory.swap.current', 'memory.swap.max',
    'memory.events', 'memory.pressure', 'cpu.pressure', 'io.max', 'io.stat', 'io.pressure',
)
T3_UNITS = ('t3code-desktop.service', 't3code-headless.service', 'personal-worker-recovery.service')
UNIT = re.compile(r'(?:app-com\.t3tools\.T3Code-.*\.scope|t3code-.*\.(?:scope|service)|t3-acp-.*|run-.*\.(?:scope|service))')


def read(path, limit=4096):
    try:
        with path.open() as stream:
            return stream.read(limit).strip()
    except OSError:
        return None


def groups(uid):
    user = f'user.slice/user-{uid}.slice'
    manager = f'{user}/user@{uid}.service'
    roots = ['', 'system.slice', 'system.slice/ssh.service', 'system.slice/tailscaled.service',
             'user.slice', user, manager]
    app = f'{manager}/app.slice'
    agents = f'{app}/app-t3code.slice/app-t3code-agents.slice'
    roots.extend((app, f'{app}/app-t3code.slice', agents))
    # Walk only the known T3 branches and keep the output bounded even when
    # thousands of scopes exist. Include intermediary delegated groups.
    queue = [(app, 4), (agents, 3)]
    while queue and len(roots) < 60:
        parent, depth = queue.pop(0)
        try:
            for entry in itertools.islice((CGROUP / parent).iterdir(), 512):
                if not entry.is_dir() or entry.is_symlink():
                    continue
                if parent in (app, agents) and not (
                    UNIT.fullmatch(entry.name) or entry.name.startswith('app-t3code-agents-')
                ):
                    continue
                group = f'{parent}/{entry.name}'
                roots.append(group)
                if depth > 1:
                    queue.append((group, depth - 1))
                if len(roots) == 60:
                    break
        except OSError:
            continue
    return {
        '/' + group: {name: value for name in LIMIT_FILES if (value := read(CGROUP / group / name)) is not None}
        for group in roots if (CGROUP / group).is_dir()
    }


def disk_counters():
    counters = {}
    for row in (read(Path('/proc/diskstats'), 16384) or '').splitlines():
        fields = row.split()
        if len(fields) >= 14:
            counters[':'.join(fields[:2])] = [int(fields[i]) for i in (3, 6, 7, 10, 11, 12, 13)]
    return counters


def disk_sample(before, after):
    result = {}
    for device in before.keys() & after.keys():
        reads, read_ms, writes, write_ms, _, busy, weighted_ms = [
            new - old for old, new in zip(before[device], after[device])
        ]
        if min(reads, read_ms, writes, write_ms, busy, weighted_ms) < 0:
            continue
        if reads or writes or busy or after[device][4]:
            result[device] = {
                'reads': reads, 'writes': writes,
                'readAwaitMs': round(read_ms / reads, 2) if reads else None,
                'writeAwaitMs': round(write_ms / writes, 2) if writes else None,
                'inFlight': after[device][4], 'busyMs': busy, 'weightedMs': weighted_ms,
            }
    return result


def log_signals():
    # Record counts and timestamps only. Relay and service messages can
    # contain endpoint URLs, paths or credentials.
    output = {'serviceWarnings': {}, 'relay': {}}
    try:
        journal = subprocess.run(
            ['journalctl', '--user', '--since=-2min', '-p', 'warning', '-n', '40',
             '--no-pager', '-o', 'json', '--output-fields=_SYSTEMD_USER_UNIT', *[f'--user-unit={unit}' for unit in T3_UNITS]],
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=2,
            env={**os.environ, 'XDG_RUNTIME_DIR': f'/run/user/{os.getuid()}'},
        )
        if journal.returncode == 0:
            for line in journal.stdout.splitlines():
                unit = json.loads(line).get('_SYSTEMD_USER_UNIT')
                if unit in T3_UNITS:
                    counts = output['serviceWarnings']
                    counts[unit] = counts.get(unit, 0) + 1
    except (OSError, ValueError, subprocess.TimeoutExpired):
        pass
    try:
        path = Path.home() / '.t3/userdata/logs/relay-client.ndjson'
        with path.open('rb') as stream:
            size = os.fstat(stream.fileno()).st_size
            stream.seek(max(0, size - 16384))
            tail = stream.read(16384).lower().splitlines()[-40:]
        output['relay'] = {
            'mtime': int(path.stat().st_mtime),
            'timeoutLines': sum(b'timeout' in line or b'inactivity' in line for line in tail),
            'dnsLines': sum(b'dns' in line for line in tail),
            'quicLines': sum(b'quic' in line for line in tail),
        }
    except OSError:
        pass
    return output


def main():
    before = disk_counters()
    started = time.monotonic()
    time.sleep(1)
    after = disk_counters()
    load = (read(Path('/proc/loadavg')) or '').split()
    stat = read(Path('/proc/stat'), 65536) or ''
    sample = {
        'time': time.time(),
        'diskIntervalMs': round((time.monotonic() - started) * 1000),
        'disk': disk_sample(before, after),
        'load': load[:4],
        'blockedTasks': next((int(line.split()[1]) for line in stat.splitlines()
                              if line.startswith('procs_blocked ')), None),
        'pressure': {name: read(Path('/proc/pressure') / name) for name in ('cpu', 'io', 'memory')},
        'cgroups': groups(os.getuid()),
        'logs': log_signals(),
    }
    # Fixed slots bound storage even after timeout, reboot or a clock change.
    directory = Path(os.environ['STATE_DIRECTORY'])
    cursor = directory / 'latest'
    count = int(sys.argv[1])
    previous = read(cursor)
    slot = (int(previous) + 1) % count if previous and previous.isdecimal() else 0
    temporary = directory / 'sample.tmp'
    temporary.write_text(json.dumps(sample) + '\n')
    temporary.replace(directory / f'{slot:04}.json')
    temporary.write_text(f'{slot}\n')
    temporary.replace(cursor)


if __name__ == '__main__':
    main()
