"""The load soak test of a worker: what runs in the guest and how its result is
judged. T3 must keep answering while agents build and the recovery jobs run;
nothing here touches a machine, the VM test (vm.py, test_soak) does."""
import json

SLOW_SECONDS = 2.0
WORKTREES = 72
TRACKED_FILES = 1200
UNTRACKED_FILES = 300

# One probe a second of the T3 local API, with the pressure the worker was
# under, until the soak ends. A probe that fails or times out is a row, not an
# error: the series is the evidence.
PROBE = '''import json, sys, time, urllib.request
seconds = float(sys.argv[1])
url = 'http://127.0.0.1:3773/.well-known/t3/environment'
end = time.monotonic() + seconds
probes = open('soak-probes.ndjson', 'w', buffering=1)
pressure = open('soak-pressure.ndjson', 'w', buffering=1)
def psi(name):
    try:
        return open('/proc/pressure/' + name).read().split('\\n')[0]
    except OSError:
        return ''
while time.monotonic() < end:
    began = time.monotonic()
    try:
        with urllib.request.urlopen(url, timeout=10) as answer:
            ok = b'environmentId' in answer.read()
    except OSError:
        ok = False
    took = time.monotonic() - began
    probes.write(json.dumps(dict(t=int(time.time()), seconds=round(took, 3), ok=ok)) + '\\n')
    pressure.write(json.dumps(dict(t=int(time.time()), cpu=psi('cpu'), io=psi('io'), memory=psi('memory'))) + '\\n')
    time.sleep(max(0, 1 - took))
'''

# Heavy work of one kind, as an agent's build would be. The kernel may kill a
# memory job at the cap of its scope: that is the policy working, and the soak
# goes on without it.
LOAD = '''import mmap, os, subprocess, sys, tempfile, time
kind = sys.argv[1]
def available_mib():
    for line in open('/proc/meminfo'):
        if line.startswith('MemAvailable:'):
            return int(line.split()[1]) // 1024
if kind == 'cpu':
    while True:
        sum(i * i for i in range(10 ** 6))
elif kind == 'memory':
    size = max(64, available_mib() // 3) * 1024 * 1024
    block = mmap.mmap(-1, size)
    while True:
        for start in range(0, size, 4096):
            block[start] = (block[start] + 1) % 256
elif kind == 'read':
    with tempfile.NamedTemporaryFile(dir=os.path.expanduser('~')) as scratch:
        chunk = os.urandom(1024 * 1024)
        for _ in range(128):
            scratch.write(chunk)
        scratch.flush()
        os.fsync(scratch.fileno())
        while True:
            subprocess.run(['dd', 'if=' + scratch.name, 'of=/dev/null',
                            'bs=1M', 'iflag=direct', 'status=none'], check=True)
else:
    with tempfile.TemporaryFile(dir=os.path.expanduser('~')) as scratch:
        chunk = os.urandom(1024 * 1024)
        while True:
            scratch.seek(0)
            for _ in range(64):
                scratch.write(chunk)
            scratch.flush()
            os.fsync(scratch.fileno())
'''

# Many worktrees, some with a large tree of files Git does not ignore, each
# with a remote and one changed file: what wip-guard walks on a busy worker.
WORKTREE_SCRIPT = '''set -eu
export GIT_AUTHOR_NAME=soak GIT_AUTHOR_EMAIL=soak@example.invalid GIT_COMMITTER_NAME=soak GIT_COMMITTER_EMAIL=soak@example.invalid
git init --quiet --bare -b main soak-remote.git
git init --quiet -b main soak-source
cd soak-source
mkdir src
for i in $(seq 1 %(tracked)d); do printf 'file %%s\\n' "$i" > src/file-$i.txt; done
git add -A && git commit --quiet -m seed
git remote add origin ../soak-remote.git && git push --quiet origin main
cd ..
mkdir -p ~/.t3/worktrees/soak
for n in $(seq 1 %(worktrees)d); do
  git clone --quiet --local soak-remote.git ~/.t3/worktrees/soak/wt$n
  (cd ~/.t3/worktrees/soak/wt$n && git checkout --quiet -b task$n && printf 'changed\\n' > src/file-1.txt
   if [ $((n %% 4)) -eq 0 ]; then mkdir big && for i in $(seq 1 %(untracked)d); do printf 'x%%s\\n' "$i" > big/n-$i.txt; done; fi)
done
''' % dict(tracked=TRACKED_FILES, worktrees=WORKTREES, untracked=UNTRACKED_FILES)


def analyze(probes, restarts, stops, limit=SLOW_SECONDS):
    """What a soak found wrong, as sentences; empty when it passed.

    probes: rows of {seconds, ok}; restarts: watchdog restarts of T3 during the
    soak; stops: stops of T3 that ended with SIGKILL."""
    problems = []
    if not probes:
        return ['no probe of the T3 local API was recorded']
    failed = [row for row in probes if not row['ok']]
    if failed:
        problems.append('%d of %d probes of the T3 local API failed' % (len(failed), len(probes)))
    slow = [row for row in probes if row['ok'] and row['seconds'] > limit]
    if slow:
        problems.append('%d probes took more than %s s (slowest %.1f s)'
                        % (len(slow), limit, max(row['seconds'] for row in slow)))
    if restarts:
        problems.append('the watchdog restarted T3 %d times' % restarts)
    if stops:
        problems.append('T3 needed SIGKILL to stop %d times' % stops)
    return problems


def read_ndjson(text):
    rows = []
    for line in text.splitlines():
        try:
            rows.append(json.loads(line))
        except ValueError:
            pass
    return rows


def count_restarts(watchdog_log, since):
    """Restarts the watchdog logged for an unresponsive T3 at or after `since`."""
    return sum(1 for row in read_ndjson(watchdog_log)
               if row.get('event') == 'restarted' and row.get('cause') == 'unresponsive'
               and row.get('t', 0) >= since)


def count_kills(journal):
    """Stops of the unit that systemd ended with SIGKILL, from its journal."""
    return sum(1 for line in journal.splitlines()
               if "Failed with result 'timeout'" in line or 'status=9/KILL' in line)
