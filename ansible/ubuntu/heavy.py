#!/usr/bin/python3
"""Run one heavy tool behind a worker-wide queue of slots.

Managed by personal converge (tasks/resources.yml): installed beside
agent-tool.py and reached as `homelab-heavy`. Several agents on one worker may
each start a build, a type check or an Ansible run at the same time; together
they drove the load average of a 32-core worker to 208. Each heavy tool
takes a slot first, and the number of slots follows the cores of the worker
(`heavy.coresPerSlot` in the Ubuntu policy). A tool that finds no slot waits in
a queue instead of failing, and says so: `HEAVY_QUEUED`, then
`HEAVY_WAITING` with how long it has waited. New heavy jobs are also held
while the CPU or I/O pressure of the worker is above `heavy.pressureThreshold`
percent, so a worker that is already struggling does not admit more. No wait
is longer than `heavy.maxWaitSeconds`: after it the tool runs
(`HEAVY_QUEUE_TIMEOUT`), because a queue that never ends is a silent hang.

A slot is a lock held by this process only, never by the tool or the daemons it
starts, so it is released when the tool ends however it ends.

Usage: homelab-heavy COMMAND [ARGUMENT ...]
"""
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time


def slot_count(policy, cpus):
    return max(1, cpus // max(1, policy['coresPerSlot']))


def pressure(proc, kinds=('cpu', 'io')):
    """The highest 10-second `some` pressure of the given resources, in percent."""
    highest = 0.0
    for kind in kinds:
        try:
            for line in (proc / 'pressure' / kind).read_text().splitlines():
                if line.startswith('some '):
                    fields = dict(part.split('=') for part in line.split()[1:])
                    highest = max(highest, float(fields['avg10']))
        except (OSError, KeyError, ValueError):
            pass
    return highest


def take(directory, count):
    """The open lock file of a free slot, or None when every slot is taken."""
    directory.mkdir(parents=True, exist_ok=True)
    for number in range(count):
        handle = open(directory / ('slot-%d.lock' % number), 'a')
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return handle
        except OSError:
            handle.close()
    return None


def busy(directory, count):
    """How many slots are held right now."""
    held = 0
    for number in range(count):
        try:
            with open(directory / ('slot-%d.lock' % number), 'a') as handle:
                try:
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except OSError:
                    held += 1
        except OSError:
            pass
    return held


def queue(policy, directory, proc, cpus, name, say, clock=time.monotonic, sleep=time.sleep):
    """Wait for a free slot while the worker is not under pressure. Returns the
    lock to hold, or None after the longest wait."""
    count = slot_count(policy, cpus)
    started = clock()
    announced = None
    while True:
        waited = clock() - started
        calm = pressure(proc) <= policy['pressureThreshold']
        if calm:
            handle = take(directory, count)
            if handle:
                return handle, waited
        if waited >= policy['maxWaitSeconds']:
            say('HEAVY_QUEUE_TIMEOUT: %s waited %d seconds for one of %d slots; running it now.'
                % (name, waited, count))
            return None, waited
        if announced is None:
            say('HEAVY_QUEUED: %s waits for one of %d slots (%d busy)%s.'
                % (name, count, busy(directory, count),
                   '' if calm else '; the worker is under pressure'))
            announced = waited
        elif waited - announced >= policy['reportEverySeconds']:
            say('HEAVY_WAITING: %s has waited %d seconds (%d of %d slots busy).'
                % (name, waited, busy(directory, count), count))
            announced = waited
        sleep(1)


def main(argv):
    if not argv:
        sys.stderr.write('Usage: homelab-heavy COMMAND [ARGUMENT ...]\n')
        return 64
    policy = json.loads(Path(__file__).with_name('agent-tool-policy.json').read_text())['heavy']
    cpus = len(os.sched_getaffinity(0))
    runtime = Path(os.environ.get('XDG_RUNTIME_DIR') or '/tmp')
    executable = shutil.which(argv[0])
    if not executable:
        sys.stderr.write('homelab-heavy: %s: command not found\n' % argv[0])
        return 127

    def say(text):
        sys.stderr.write(text + '\n')
        sys.stderr.flush()

    handle, waited = queue(policy, runtime / 'homelab-heavy', Path('/proc'), cpus, os.path.basename(argv[0]), say)
    if waited >= 1:
        say('HEAVY_ADMITTED: %s waited %d seconds in the queue.' % (os.path.basename(argv[0]), waited))
    # close_fds: the tool and the daemons it starts never hold the slot.
    child = subprocess.Popen([executable, *argv[1:]], close_fds=True)

    def forward(signum, _frame):
        child.send_signal(signum)

    for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
        signal.signal(number, forward)
    code = child.wait()
    if handle:
        handle.close()
    return 128 - code if code < 0 else code


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
