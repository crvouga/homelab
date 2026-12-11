"""Opt-in real Ubuntu/systemd test in a disposable QEMU guest, not live acceptance.
Build test tooling with the adjacent Dockerfile. Run with /dev/kvm, repository
mounted read-only at /workspace and an empty temporary directory at /artifacts.
No host networking, host root mount, Docker socket or production secrets allowed.
"""
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import time
import tomllib
import urllib.request

import soak_fixture
from vm_fixture import memory_fixture_ready, validate_fixture_paths

ROOT = Path('/artifacts')
MODE = os.environ.get('HOMELAB_VM_MODE', 'baseline')
BOOTSTRAP = MODE == 'bootstrap'
# The desktop session needs a desktop installed in the guest: several GiB and
# a graphical login on QEMU's virtual display. Opt in with FLEET_TEST_DESKTOP=1.
DESKTOP = os.environ.get('FLEET_TEST_DESKTOP') == '1'
# The load soak test (soak_fixture.py) runs for this many seconds when it is
# set, and then replaces the rest of the baseline run: the scheduled soak job
# sets it to twenty minutes. Unset, the baseline run does not soak.
SOAK_SECONDS = int(os.environ.get('FLEET_SOAK_SECONDS') or 0)
HOME = '/home/fleettest'
SERVER = 't3code-headless.service'
APP = 't3code-desktop.service'
IMAGE_SHA = '5645d0318ad21f643ebb1ac4567514620e9893380b07b0201fda163baa5b7eb5'
# Package installs from snapshot.ubuntu.com can take over ten minutes when the
# snapshot service is slow. Allow the production baseline's thirty minutes
# plus setup/reporting overhead; the job still bounds the whole run.
COMMAND_TIMEOUT = 2100
# The exposure policy this guest declares (worker_exposure, as converge
# passes it from exposure in fleet.json): one port held to the tailnet, as for
# a remote desktop that cannot bind one address, and one opened to everyone,
# which is the control that shows a connection from outside arrives at all.
TAILNET_ONLY_PORT = 3389
PUBLIC_PORT = 3390
# Declared to the check only, never to the play: no loaded rule holds it.
UNSYNCED_PORT = 3391
EXPOSURE = {'tailnetOnlyPorts': [{'protocol': 'tcp', 'port': TAILNET_ONLY_PORT}], 'publicPorts': [{'protocol': 'tcp', 'port': PUBLIC_PORT}]}
BANNER = 'fleet-exposure-fixture'


def run(args, *, timeout=COMMAND_TIMEOUT, **kwargs):
    try:
        result = subprocess.run(args, capture_output=True, text=True, timeout=timeout, **kwargs)
    except subprocess.TimeoutExpired as expired:
        # What the command printed before it was cut off is the evidence.
        partial = ''.join(part.decode(errors='replace') if isinstance(part, bytes) else part or '' for part in (expired.stdout, expired.stderr))
        (ROOT / 'last-failure.log').write_text(partial)
        raise RuntimeError(f'Disposable VM command did not end within {timeout} seconds; inspect private artifact last-failure.log') from None
    if result.returncode:
        (ROOT / 'last-failure.log').write_text(result.stdout + result.stderr)
        raise RuntimeError('Disposable VM command failed; inspect private artifact last-failure.log')
    return result


AGENTS = 'app-t3code-agents'
THREAD = AGENTS + '-fixture'
QUIET = 'homelab-quiet.service'
BUSY = 'homelab-pressure-fixture.service'


def settled_slice_policy(ssh, *, seconds=120):
    """check_slice_policy once T3 and the limit watcher have settled after a boot.

    SSH answers before T3 writes its runtime slice override and before
    personal-fleet-agent-limits restores the declared one, so a check at that
    instant sees T3's value. The declared limit must hold within the deadline.
    """
    deadline = time.monotonic() + seconds
    while True:
        try:
            return check_slice_policy(ssh)
        except AssertionError:
            if time.monotonic() > deadline:
                raise
            time.sleep(3)


def check_slice_policy(ssh, *, check_io=True):
    assert run(ssh + ['systemctl show user@$(id -u).service -p ManagedOOMMemoryPressure --value']).stdout.strip() == 'auto'
    policy = json.loads(Path('/workspace/ansible/ubuntu/policy.json').read_text())['resourceSafety']
    limits = policy['agentSlice']
    meminfo = run(ssh + ['cat /proc/meminfo']).stdout.splitlines()
    memory_mib = int(next(line for line in meminfo if line.startswith('MemTotal:')).split()[1]) // 1024
    for name, high, maximum in [(AGENTS, 'highPercent', 'maxPercent'), (THREAD, 'threadHighPercent', 'threadMaxPercent')]:
        unit = name + '.slice'
        run(ssh + [f'systemctl --user start {unit}'])
        assert run(ssh + [f'systemctl --user show {unit} -p ManagedOOMMemoryPressure --value']).stdout.strip() == 'auto'
        for prop, mib in [('MemoryHigh', memory_mib * limits[high] // 100),
                          ('MemoryMax', memory_mib * limits[maximum] // 100),
                          ('MemorySwapMax', limits['swapMiB'])]:
            value = run(ssh + [f'systemctl --user show {unit} -p {prop} --value']).stdout.strip()
            assert value == str(mib * 1024 * 1024), (unit, prop, mib, value)

    group = run(ssh + [f'systemctl --user show {AGENTS}.slice -p ControlGroup --value']).stdout.strip()
    app = group.split('/app-t3code.slice/', 1)[0]
    high, maximum, swap = run(ssh + [f'cd /sys/fs/cgroup{app} && cat memory.high memory.max memory.swap.max']).stdout.split()
    assert 0 < int(high) < int(maximum)
    assert int(swap) == policy['agentSlice']['swapMiB'] * 1024 * 1024
    # The guest's systemd must resolve the filesystem and write kernel io.max.
    read_rate = int(policy['t3Workloads']['readBandwidth'].removesuffix('M')) * 1_000_000
    read_iops = policy['t3Workloads']['readIOPS']
    if check_io:
        io = run(ssh + [f'cat /sys/fs/cgroup{group}/io.max']).stdout.splitlines()
        assert any({f'rbps={read_rate}', f'riops={read_iops}'} <= set(row.split()) for row in io), io

    for mode in ('--pipe --wait', '--scope'):
        actual = run(ssh + [f'systemd-run --user --quiet {mode} cat /proc/self/cgroup']).stdout.strip()
        assert f'/{AGENTS}.slice/run-' in actual, actual


def pressure_sample(ssh):
    start = time.monotonic()
    command = f"""set -e
{answers(SERVER)}
systemctl --user is-active --quiet {QUIET}
cg=/sys/fs/cgroup$(systemctl --user show {THREAD}.slice -p ControlGroup --value)
for dir in "$cg" "$(dirname "$cg")"; do
  cat "$dir/memory.pressure" "$dir/memory.swap.current"
  grep -E '^(pgscan|pgsteal) ' "$dir/memory.stat"
done
grep -E '^pswp(in|out) ' /proc/vmstat"""
    result = subprocess.run(ssh + [command], capture_output=True, text=True, timeout=5)
    if result.returncode:
        diagnosis = subprocess.run(ssh + ['systemctl --user show t3code-headless.service homelab-quiet.service -p ActiveState,SubState,Result,MainPID; sudo journalctl -u systemd-oomd -u personal-fleet-pressure-guard --since=20min --no-pager -o cat; journalctl --user -u homelab-quiet.service --since=20min --no-pager -o cat'],
                                   capture_output=True, text=True, timeout=15)
        (ROOT / 'pressure-availability-failure.log').write_text(result.stdout + result.stderr + diagnosis.stdout + diagnosis.stderr)
        raise RuntimeError('Memory trial availability failed; inspect private artifact pressure-availability-failure.log')
    print(json.dumps(dict(ssh_ms=round(1000 * (time.monotonic() - start)),
                          quiet='active', samples=result.stdout.splitlines())), flush=True)


def test_agent_pressure(ssh):
    """Exercise reclaim inside a small test cgroup in the disposable guest."""
    # Keep the fixture small enough that even without oomd its hard cap bounds
    # the damage. File-backed pages drive reclaim on repeated scans.
    script = """import mmap, sys, tempfile, time
from pathlib import Path
controlled = len(sys.argv) > 1
group = Path('/sys/fs/cgroup' + Path('/proc/self/cgroup').read_text().strip().split('::',1)[1])
def stalled():
    line = (group / 'memory.pressure').read_text().splitlines()[-1]
    return int(line.split('total=')[1]) / 1000000
end = time.monotonic() + 65 if sys.argv[1:] == ["paced"] else float("inf")
with tempfile.TemporaryFile() as f:
    f.truncate(160 * 1024 * 1024)
    with mmap.mmap(f.fileno(), 0) as pages:
        while not controlled or time.monotonic() < end:
            for start in range(0, len(pages), 1024 * 1024):
                before = time.monotonic()
                baseline = stalled() if controlled else 0
                for i in range(start, start + 1024 * 1024, 4096):
                    pages[i] = (pages[i] + 1) % 256
                if controlled:
                    # Pace the fixture at 75% full PSI, above the removed aggregate
                    # kill threshold. The saturating run never sleeps.
                    time.sleep(max(0, (stalled() - baseline) / 0.75 - (time.monotonic() - before)))
"""
    subprocess.run(ssh + ['cat > pressure-fixture.py'], input=script.encode(),
                   capture_output=True, check=True)
    settled_slice_policy(ssh)
    archive = subprocess.run(['tar', '-C', '/workspace', '-cf', '-', 'cliproxy/tests', 'cliproxy/scripts', 'cliproxy/models.json'],
                             capture_output=True, check=True)
    subprocess.run(ssh + ['tar -xf -'], input=archive.stdout, check=True)
    ready = memory_fixture_ready(ssh, run, SERVER, answers(SERVER))
    (ROOT / 'memory-readiness.json').write_text(json.dumps({'ready': ready}))
    print('memory fixture ready: ' + ', '.join(ready), flush=True)
    # The observer owns this lifetime. A fixed sleep can expire during slow
    # reclaim and incorrectly report a killed session after containment passed.
    run(ssh + [f'systemd-run --user --unit={QUIET} --slice={THREAD}.slice sleep infinity'])
    unit = BUSY
    runaway_unit = 't3code-runaway.scope'
    launch = (f'systemd-run --user --unit={unit} --slice={THREAD}.slice '
              '--property=MemoryHigh=24M --property=MemoryMax=256M --property=RuntimeMaxSec=150 ')
    try:
        # Run a real repository test while a bounded reclaim burst shares its session.
        # --pipe forwards the session's output, the evidence when it fails.
        evidence = ROOT / 'pressure-trial.log'
        with evidence.open('wb') as log:
            trial = subprocess.Popen(ssh + [launch + """--pipe --wait --collect /bin/sh -ec 'python3 pressure-fixture.py paced & pid=$!; python3 -m compileall -q -f cliproxy & build=$!; python3 -m unittest discover -s cliproxy/tests -p test_model_protocol.py; wait "$build"; wait "$pid"'"""],
                                     stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT)
            while trial.poll() is None:
                pressure_sample(ssh)
                time.sleep(2)
        if trial.returncode:
            (ROOT / 'last-failure.log').write_bytes(evidence.read_bytes())
            raise RuntimeError('A test session under paced pressure failed; inspect private artifact last-failure.log')
        start = run(ssh + ['date +%s']).stdout.strip()
        run(ssh + [launch + 'python3 pressure-fixture.py bounded'])
        # Sustained reclaim must leave SSH, T3 and the quiet session alive.
        # The hard cap bounds memory even without aggregate pressure killing.
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            pressure_sample(ssh)
            time.sleep(2)
        run(ssh + [f'systemctl --user is-active --quiet {unit}'])
        peak = int(run(ssh + [f'cat /sys/fs/cgroup$(systemctl --user show {unit} -p ControlGroup --value)/memory.peak']).stdout)
        assert peak <= 256 * 1024 * 1024, peak
        journal = run(ssh + [f'sudo journalctl -u systemd-oomd --since=@{start} --no-pager -o cat'])
        assert not any('Killed' in line for line in journal.stdout.splitlines()), journal.stdout
        run(ssh + [f'systemctl --user stop {unit}'])
        runaway = """import json, subprocess
from pathlib import Path
group = Path('/sys/fs/cgroup' + Path('/proc/self/cgroup').read_text().strip().split('::', 1)[1])
# Transient unit properties can be overridden by the managed prefix drop-in.
# Keep this scope's OOM trial below the parent slice's reclaim threshold.
# The preceding trials already exercise throttling at memory.high.
subprocess.run(['systemctl', '--user', 'set-property', '--runtime', group.name,
                'MemoryHigh=infinity', 'MemoryMax=64M', 'MemorySwapMax=0'], check=True)
assert (group / 'memory.high').read_text().strip() == 'max'
cap = int((group / 'memory.max').read_text())
assert cap == 64 * 1024 * 1024
assert int((group / 'memory.swap.max').read_text()) == 0
policy = subprocess.run(['systemctl', '--user', 'show', group.name, '-p', 'OOMPolicy', '--value'], capture_output=True, text=True, check=True).stdout.strip()
print(json.dumps(dict(oom_policy=policy, oom_group=(group / 'memory.oom.group').read_text().strip(), memory_max=(group / 'memory.max').read_text().strip())), flush=True)
assert policy == 'continue'
assert (group / 'memory.oom.group').read_text().strip() == '0'
before = int(dict(line.split() for line in (group / 'memory.events').read_text().splitlines())['oom_kill'])
# A scope inherits the SSH session's OOM protection. Only the disposable
# allocator should be an eligible victim, as a real agent process is.
allocate = '''from pathlib import Path
adjustment = Path('/proc/self/oom_score_adj')
adjustment.write_text('1000')
assert adjustment.read_text().strip() == '1000'
x = bytearray(128 * 1024 * 1024)
x[::4096] = b"X" * (len(x) // 4096)
'''
child = subprocess.run(['python3', '-c', allocate], timeout=30)
print(json.dumps(dict(child_returncode=child.returncode)), flush=True)
assert child.returncode == -9, child.returncode
after = int(dict(line.split() for line in (group / 'memory.events').read_text().splitlines())['oom_kill'])
assert after > before
assert int((group / 'memory.peak').read_text()) <= cap
"""
        subprocess.run(ssh + ['cat > runaway-fixture.py'], input=runaway.encode(), check=True, timeout=10)
        containment = run(ssh + [f'systemd-run --user --scope --unit={runaway_unit} --slice={THREAD}.slice '
                   '--property=MemoryHigh=infinity --property=MemoryMax=64M --property=MemorySwapMax=0 '
                   'python3 -u runaway-fixture.py'], timeout=45)
        (ROOT / 'memory-containment.log').write_text(containment.stdout + containment.stderr)
        pressure_sample(ssh)
        print('SSH and the quiet session stayed live while the hard cap contained a thrashing session', flush=True)
    finally:
        subprocess.run(ssh + [f'systemctl --user stop {unit} {QUIET} {runaway_unit}'], capture_output=True, timeout=10)


def test_pull_user_bus(ssh):
    """Run a user-manager probe inside the installed system service."""
    run(ssh + ["""set -eu
unit=homelab-worker-pull.service
drop=/run/systemd/system/$unit.d
sudo mkdir -p "$drop"
cleanup() {
  sudo rm -f "$drop/90-test-user-bus.conf"
  sudo systemctl daemon-reload
}
trap cleanup EXIT
printf '%s\n' '[Service]' 'ExecStart=' 'ExecStart=/usr/bin/systemctl --user is-active basic.target' |
  sudo tee "$drop/90-test-user-bus.conf" >/dev/null
sudo systemctl daemon-reload
sudo systemctl start "$unit"
"""])
    print('Worker pull system service reached the development user manager', flush=True)


def test_io_guard(ssh):
    """Give one disposable block device slow writes while SSH and another session stay live."""
    quiet = 't3code-quiet.scope'
    writer = 't3code-writer.scope'
    scope = ['systemd-run', '--user', '--scope', f'--slice={THREAD}.slice']
    # Never delay the guest's system disk. The mapper addresses only a new loop file.
    run(ssh + ["""set -eu
sudo modprobe dm-delay || sudo apt-get install -y linux-modules-extra-$(uname -r)
truncate -s 64M io-fixture.img
loop=$(sudo losetup --find --show io-fixture.img)
echo "$loop" > io-fixture.loop
echo "0 $(sudo blockdev --getsz "$loop") delay $loop 0 0 $loop 0 80" | sudo dmsetup create fleet-io-fixture
sudo chown "$(id -u)" /dev/mapper/fleet-io-fixture"""])
    def start(name, command):
        return subprocess.Popen(ssh + [' '.join([*scope, '--unit=' + name, command])],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    quiet_process = start(quiet, """python3 -c 'import time; pages=bytearray(96*1024*1024); time.sleep(240)'""")
    try:
        wait_for(ssh, f'systemctl --user is-active --quiet {quiet}', 15, 'quiet session did not start')
        started = run(ssh + ['date +%s']).stdout.strip()
        # Synchronous, unbuffered writes to the scratch device. Each write takes
        # at least 80 ms, so the 32-block burst ends well inside the grace period.
        write = 'dd if=/dev/zero of=/dev/mapper/fleet-io-fixture bs=4096 oflag=direct status=none'
        burst = start(writer, write + ' count=32')
        assert burst.wait(timeout=30) == 0, 'short write burst was interrupted'
        busy = start(writer, write + ' count=2000')
        deadline = time.monotonic() + 140
        while time.monotonic() < deadline:
            before = time.monotonic()
            sample = subprocess.run(ssh + [f'''set -e
systemctl --user is-active --quiet {quiet}
{answers(SERVER)}
cat /proc/pressure/io
# What the guard reads: its state, the writer's stalls and bytes, the root's bytes.
systemctl is-active personal-fleet-pressure-guard || true
cg=/sys/fs/cgroup$(systemctl --user show {writer} -p ControlGroup --value)
tail -1 "$cg/io.pressure" 2>/dev/null || true
sed 's/^/writer /' "$cg/io.stat" 2>/dev/null || true
dev=$(lsblk -dno MAJ:MIN /dev/mapper/fleet-io-fixture | tr -d ' ')
grep "^$dev " /sys/fs/cgroup/io.stat | sed 's/^/root /' || true
sudo journalctl -u personal-fleet-pressure-guard --since=@{started} -o cat | grep -v '^{{' | tail -3 || true
sudo journalctl -u personal-fleet-pressure-guard --since=@{started} -o cat | grep '^{{' || true'''],
                                    capture_output=True, text=True, timeout=5, check=True)
            print(json.dumps(dict(io_fixture=sample.stdout.splitlines(),
                                  ssh_ms=round(1000*(time.monotonic()-before)))), flush=True)
            decisions = [json.loads(line) for line in sample.stdout.splitlines() if line.startswith('{')]
            if decisions:
                assert all(d['reason'] == 'io' and d['scope'] == writer for d in decisions), decisions
                assert busy.wait(timeout=10) != 0
                return
            time.sleep(2)
        raise RuntimeError('guard did not attribute sustained stalls to the writer')
    finally:
        run(ssh + [f'systemctl --user stop {writer} {quiet} || true; sudo dmsetup remove fleet-io-fixture && sudo losetup -d "$(cat io-fixture.loop)"'])
        quiet_process.wait(timeout=10)


def main():
    ROOT.mkdir(exist_ok=True)
    validate_fixture_paths('/workspace', ROOT, '/verification', MODE, '/bootstrap' if BOOTSTRAP else None)
    image = ROOT / 'ubuntu.img'
    if not image.exists():
        with urllib.request.urlopen('https://cloud-images.ubuntu.com/releases/resolute/release-20261016/ubuntu-26.04-server-cloudimg-amd64.img', timeout=60) as response, image.open('wb') as target:
            while chunk := response.read(1024 * 1024):
                target.write(chunk)
    assert hashlib.file_digest(image.open('rb'), 'sha256').hexdigest() == IMAGE_SHA
    print('verified Ubuntu cloud image', flush=True)
    if not (ROOT / 'client').exists():
        run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(ROOT / 'client')])
    if not (ROOT / 'host').exists():
        run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(ROOT / 'host')])
    private = '\n'.join('    ' + line for line in (ROOT / 'host').read_text().splitlines())
    public = (ROOT / 'host.pub').read_text().strip()
    (ROOT / 'known_hosts').write_text('[127.0.0.1]:2222 ' + public + '\n')
    (ROOT / 'user-data').write_text(f'''#cloud-config
users:
  - name: fleettest
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys:
      - {(ROOT / 'client.pub').read_text().strip()}
write_files:
  - path: /etc/homelab-disposable-vm
    permissions: '0400'
    content: homelab-disposable-vm
ssh_keys:
  ed25519_private: |
{private}
  ed25519_public: {public}
{"" if BOOTSTRAP else "packages: [ansible-core]"}
''')
    (ROOT / 'meta-data').write_text('instance-id: disposable-fleet-test\nlocal-hostname: disposable-fleet-test\n')
    run(['cloud-localds', str(ROOT / 'seed.img'), str(ROOT / 'user-data'), str(ROOT / 'meta-data')])
    if not (ROOT / 'guest.qcow2').exists():
        run(['qemu-img', 'create', '-f', 'qcow2', '-F', 'qcow2', '-b', str(image), str(ROOT / 'guest.qcow2'), '64G' if BOOTSTRAP else '24G'])
    ssh = ['ssh', '-i', str(ROOT / 'client'), '-o', 'IdentitiesOnly=yes', '-o', 'StrictHostKeyChecking=yes', '-o', f'UserKnownHostsFile={ROOT}/known_hosts', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=3', '-p', '2222', 'fleettest@127.0.0.1']
    log = (ROOT / 'serial.log').open('w')
    vm = guest(log)
    try:
        wait_for(ssh, 'true', 240, 'VM fixture SSH did not become ready; memory verification did not start')
        if BOOTSTRAP:
            # The bootstrap starts as soon as SSH answers, as a pipeline would:
            # it waits for the machine's own first boot (cloud-init) itself.
            print('fresh verified SSH; first boot may still be running', flush=True)
            # The official cloud image includes Git. Remove it only in this
            # disposable fixture to exercise the minimal-target boundary,
            # waiting for any package work first boot is still doing.
            run(ssh + ['sudo apt-get -o DPkg::Lock::Timeout=900 remove --yes git'])
            run(ssh + ['! command -v node && ! command -v bun && ! command -v mise && ! command -v git'])
            print('fresh target has no Node, Bun, mise or Git; invoking production SSH bootstrap', flush=True)
            run(ssh + ['mkdir -p work && printf preserved > work/uncommitted'])
            result = subprocess.run(['/verification/bootstrap', str(ROOT), '/bootstrap'], capture_output=True, text=True, timeout=5500)
            (ROOT / 'bootstrap-result.json').write_text(result.stdout)
            assert result.returncode == 0, 'production bootstrap did not reach node convergence; inspect redacted bootstrap-result.json'
            wait_for(ssh, answers(SERVER), 60, 'the bootstrapped T3 server did not answer its local API')
            evidence = ('set -e; sha256sum work/uncommitted /etc/ssh/ssh_host_ed25519_key.pub '
                        '~/.ssh/homelab-git-signing.pub; stat -c "%i %y" '
                        '/etc/systemd/logind.conf.d/60-personal-fleet.conf /etc/ssh/sshd_config.d/60-personal-fleet.conf; '
                        'systemctl --user show t3code-headless.service -p MainPID -p ActiveEnterTimestampMonotonic; '
                        'stat -Lc "%i %z" "$(~/.local/bin/mise which bun)"')
            before = run(ssh + [evidence]).stdout
            for phase in ('repeat', 'repair', 'after-repair'):
                if phase == 'repair':
                    run(ssh + ['sed -i "s/name = .*$/name = drift/" ~/.config/git/config && test "$(git config user.name)" = drift'])
                repeated = subprocess.run(['/verification/bootstrap', str(ROOT), '/bootstrap'], capture_output=True, text=True, timeout=5500)
                (ROOT / f'bootstrap-{phase}-result.json').write_text(repeated.stdout)
                assert repeated.returncode == 0, f'{phase} failed to converge the enrolled worker'
                assert run(ssh + [evidence]).stdout == before, f'{phase} replaced a healthy service, tool, key or managed file'
                run(ssh + [f'test "$(git config user.name)" = Fixture && {answers(SERVER)}'])
            print('production bootstrap, second apply, repair and post-repair apply preserved the T3 process, tool and identities', flush=True)
            return
        # The baseline-only run applies Ansible directly, which first boot
        # installs (packages above): it waits for first boot itself.
        run(ssh + ['cloud-init status --wait --long'])
        print('fresh verified SSH and cloud-init complete', flush=True)
        verification = Path('/verification/verify')
        assert verification.exists(), 'Compile the tracked runtime-check.ts fixture and mount /verification first'
        subprocess.run(ssh + ['cat > verify && chmod 700 verify'], input=verification.read_bytes(), capture_output=True, check=True, timeout=60)
        run(ssh + ['mkdir -p baseline && mkdir -p work && printf preserved > work/uncommitted'])
        archive = subprocess.run(['tar', '-C', '/workspace/ansible/ubuntu', '-cf', '-', '.'], capture_output=True, check=True).stdout
        subprocess.run(ssh + ['tar -C baseline -xf -'], input=archive, capture_output=True, check=True)
        fixture_setup = 'cd baseline && ansible-playbook tests/fixture.yml'
        setup = run(ssh + [fixture_setup])
        (ROOT / 'fixture-setup.log').write_text(setup.stdout + setup.stderr)
        print('fixture setup ready: files installed; package timers disabled; existing transactions finished', flush=True)
        command = "cd baseline && ansible-playbook baseline.yml --extra-vars '" + json.dumps({'development_user': 'fleettest', 'development_uid': 1000, 'development_home': HOME, 'tailscale_address': '100.64.0.2', 'ssh_port': 22, 'worker_exposure': EXPOSURE, 'worker_tool_profiles': ['web']}) + "'"
        first = run(ssh + [command])
        (ROOT / 'first-apply.log').write_text(first.stdout + first.stderr)
        test_pull_user_bus(ssh)
        if DESKTOP and not SOAK_SECONDS:
            setup = run(ssh + [fixture_setup])
            (ROOT / 'fixture-before-reboot.log').write_text(setup.stdout + setup.stderr)
            reboot(ssh)
            t3 = test_headless(ssh)
            assert t3, 'desktop recovery requires the pinned T3 build'
            test_desktop(ssh, t3)

            def cut_power():
                nonlocal vm
                vm = power_cycle(vm, log)

            test_screen_sharing(ssh, cut_power)
            print('Desktop T3 and RDP recovered after an unclean power cycle with the login keyring locked', flush=True)
            return
        # Simulate an installed old policy and both persistent and runtime
        # overrides on existing slices; converge must migrate them live.
        run(ssh + [f"""set -eu
systemd-run --user --unit={QUIET} --slice={THREAD}.slice sleep 600
systemctl --user show {QUIET} -p MainPID --value > migration.pid
systemctl show user@$(id -u).service -p MainPID --value > migration-user-service.pid
sudo systemctl set-property user@$(id -u).service ManagedOOMMemoryPressure=kill
sudo systemctl set-property --runtime user@$(id -u).service ManagedOOMMemoryPressure=kill
systemctl --user set-property app.slice MemorySwapMax=4G
systemctl --user set-property --runtime app.slice MemorySwapMax=4G
for unit in {AGENTS}.slice {THREAD}.slice; do
  systemctl --user set-property "$unit" ManagedOOMMemoryPressure=kill
  systemctl --user set-property --runtime "$unit" ManagedOOMMemoryPressure=kill
done
"""])
        second = run(ssh + [command])
        (ROOT / 'repeat-apply.log').write_text(second.stdout + second.stderr)
        assert 'changed=0' not in second.stdout, 'migration did not remove old overrides'
        check_slice_policy(ssh, check_io=False)
        run(ssh + [f'test "$(cat migration.pid)" = "$(systemctl --user show {QUIET} -p MainPID --value)" && systemctl --user stop {QUIET}'])
        run(ssh + ['test "$(cat migration-user-service.pid)" = "$(systemctl show user@$(id -u).service -p MainPID --value)"'])
        third = run(ssh + [command])
        assert 'changed=0' in third.stdout, 'post-migration run changed configuration'
        test_drift(ssh, command)
        run(ssh + ['test "$(cat work/uncommitted)" = preserved && sudo visudo -c && test "$(systemctl is-enabled sleep.target)" = masked'])
        # No tailnet here and the session arrives from outside it: the firewall
        # loads, but keeps SSH open rather than lock the test out.
        run(ssh + ['sudo sshd -T | grep -qx "passwordauthentication no" && sudo sshd -T | grep -qx "permitrootlogin no" && sudo nft list table inet personal_fleet | grep -q "policy drop" && sudo nft list table inet personal_fleet | grep -q public-ssh'])
        assert holds_tailnet_only(ssh), 'the firewall the play loaded holds no tailnet-only rule for the declared port'
        # Baseline enables Ubuntu's update timers. Restore the fixture's
        # package isolation after its final apply, before the reboot and
        # memory checks. The play also waits for any transaction that started.
        setup = run(ssh + [fixture_setup])
        (ROOT / 'fixture-before-reboot.log').write_text(setup.stdout + setup.stderr)
        # Keep the live migration checks above on the original user manager.
        # Start a fresh one with the baseline's I/O delegation before testing T3.
        reboot(ssh)
        t3 = test_headless(ssh)
        if SOAK_SECONDS:
            if t3 and DESKTOP:
                test_desktop(ssh, t3)
                test_soak(ssh, APP)
            else:
                test_soak(ssh, SERVER)
            return
        test_agent_pressure(ssh)
        test_agent(ssh)
        reboot(ssh)
        settled_slice_policy(ssh)
        test_io_guard(ssh)
        run(ssh + ['test "$(systemctl is-enabled sleep.target)" = masked && test "$(cat work/uncommitted)" = preserved && sudo nft list table inet personal_fleet | grep -q "policy drop"'])
        # No play ran since the reboot: personal-fleet-firewall.service loaded it.
        run(ssh + ['systemctl is-active --quiet personal-fleet-firewall.service'])
        assert holds_tailnet_only(ssh), 'the firewall loaded at boot holds no tailnet-only rule for the declared port'
        if t3:
            after_headless_reboot(ssh, t3)
            # A second boot, this one without a clean shutdown: QEMU is
            # stopped the way a power toggle stops a machine, then started
            # again on the same disk. The server must answer within the
            # declared boot limit with nobody logged in.
            previous_boot = boot_id(ssh)
            vm = power_cycle(vm, log)
            after_unclean_boot(ssh, SERVER, previous_boot)
        test_exposure(ssh)
        verification = Path('/verification/verify')
        if verification.exists():
            subprocess.run(ssh + ['cat > verify && chmod 700 verify'], input=verification.read_bytes(), capture_output=True, check=True, timeout=60)
            evidence = run(ssh + ['./verify'])
            (ROOT / 'boot-policy-evidence.json').write_text(evidence.stdout)
            print('production boot-policy observer passed after VM reboot', flush=True)
        run(ssh + ['systemctl is-active beszel-agent.service && test \"$(sudo cat /var/lib/beszel-agent/fixture-preserved)\" = preserved'])
        print(json.dumps({'passed': ['Ubuntu baseline apply', 'repeat no-op', 'sudoers validation', 'sleep target masked', 'reboot and fresh SSH', 'uncommitted file preserved', 'sleep/SSH drift repair and injected capacity gate', 'native Beszel agent no-op/crash/reboot with intentionally unreachable fixture hub', 'keys-only sshd without root login, and the fleet firewall loaded at apply and boot with SSH kept open while no tailnet session proves the manager path', 'tailnet-only port: its rule loaded at apply and at boot, worker:exposure passing for a listener on every address and failing for a declared port without a loaded rule, and the port closed on the guest network interface while a public port answers'] + (['headless T3 server: install, no-op, killed process restarted, stopped server started by the recovery timer, started at boot with nobody logged in, managed update policy, its CPU/I/O/memory reserve, agent scopes started from its environment in the agents slice under the managed limits and surviving its restart, the headless browser of the web profile launched from its environment, a pairing code minted by the pinned CLI, the idle probe reading its state, answering within the boot limit after an unclean power cycle'] if t3 else []), 'unverified': ['Tailscale', 'closing public SSH over a tailnet session', 'paired T3', 'Beszel agent/private metrics', 'full remote bootstrap']}), flush=True)
    finally:
        # Preserve failure evidence on disk before terminating the disposable VM.
        # This is fixture cleanup, not a claimed power-loss acceptance test.
        try:
            subprocess.run(ssh + ['sync'], capture_output=True, timeout=15)
        except subprocess.TimeoutExpired:
            pass
        vm.terminate()
        try:
            vm.wait(timeout=15)
        except subprocess.TimeoutExpired:
            vm.kill()
            vm.wait()
        log.close()


def pins():
    """The T3 release mise.toml pins, with its digests: never written here."""
    with open('/workspace/mise.toml', 'rb') as source:
        variables = tomllib.load(source)['vars']
    return variables['t3_version'], variables['t3_linux_x64_sha256'], variables['t3_desktop_amd64_sha256']


def download(url, target, digest):
    if not target.exists():
        with urllib.request.urlopen(url, timeout=120) as response, target.open('wb') as out:
            while chunk := response.read(1024 * 1024):
                out.write(chunk)
    assert hashlib.file_digest(target.open('rb'), 'sha256').hexdigest() == digest, f'{target.name} does not match its pin'


def variables(**extra):
    return json.dumps({'development_user': 'fleettest', 'development_uid': 1000, 'development_home': HOME, 'development_source': f'{HOME}/source', **extra})


def play(ssh, playbook, **extra):
    return run(ssh + [f"cd baseline && ansible-playbook {playbook} --extra-vars '{variables(**extra)}'"])


def user(ssh, command):
    return run(ssh + [f'XDG_RUNTIME_DIR=/run/user/1000 {command}'])


def main_pid(ssh, unit):
    return user(ssh, f'systemctl --user show {unit} -p MainPID --value').stdout.strip()


def wait_for(ssh, command, seconds, message):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if subprocess.run(ssh + [command], capture_output=True, timeout=20).returncode == 0:
            return time.monotonic() - (deadline - seconds)
        time.sleep(5)
    raise AssertionError(message)


def answers(unit):
    return f'XDG_RUNTIME_DIR=/run/user/1000 systemctl --user is-active --quiet {unit} && curl --fail --silent --max-time 10 http://127.0.0.1:3773/.well-known/t3/environment | grep -q environmentId'


def guest(log):
    return subprocess.Popen(['qemu-system-x86_64', '-enable-kvm', '-cpu', 'host', '-smp', '2', '-m', '4096', '-display', 'none', '-serial', 'stdio', '-drive', f'file={ROOT}/guest.qcow2,if=virtio', '-drive', f'file={ROOT}/seed.img,format=raw,if=virtio', '-netdev', 'user,id=net0,hostfwd=tcp:127.0.0.1:2222-:22' + ''.join(f',hostfwd=tcp:127.0.0.1:{port}-:{port}' for port in (TAILNET_ONLY_PORT, PUBLIC_PORT)), '-device', 'virtio-net-pci,netdev=net0'], stdout=log, stderr=log)


def power_cycle(vm, log):
    """Stop the guest the way a power toggle does, then start it again on the
    same disk. A `reboot` lets systemd shut down; this does not. The returned
    process is the one the fixture's cleanup ends."""
    vm.terminate()
    try:
        vm.wait(timeout=15)
    except subprocess.TimeoutExpired:
        vm.kill()
        vm.wait()
    return guest(log)


def boot_id(ssh):
    return run(ssh + ['cat /proc/sys/kernel/random/boot_id']).stdout.strip()


def after_unclean_boot(ssh, unit, previous_boot):
    """Verify the live API and the production readiness observation."""
    limit = json.loads(Path('/workspace/ansible/ubuntu/policy.json').read_text())['t3Service']['bootServingSeconds']
    marker = '"$XDG_RUNTIME_DIR/personal-t3-boot-readiness-ms"'
    wait_for(ssh, answers(unit), limit, f'{unit} did not answer within {limit} seconds of an unclean boot')
    assert boot_id(ssh) != previous_boot, 'the guest did not boot again'
    wait_for(ssh, f'test -s {marker}', limit, 'the production T3 readiness probe did not record this boot')
    serving = int(run(ssh + [f'cat {marker}']).stdout) / 1000
    assert 0 < serving <= limit, f'{unit} first answered {serving:.3f} seconds after the unclean boot, past {limit}'
    if unit == SERVER:
        run(ssh + ['test "$(loginctl show-user fleettest -p Linger --value)" = yes && test "$(cat ~/.t3/fleet-test-preserved)" = preserved'])
    print(f'The production probe recorded {unit} serving {serving:.3f} seconds after an unclean power cycle', flush=True)


def reboot(ssh):
    boot = boot_id(ssh)
    subprocess.run(ssh + ['sudo reboot'], capture_output=True, timeout=10)
    time.sleep(3)
    for _ in range(120):
        result = subprocess.run(ssh + ['cat /proc/sys/kernel/random/boot_id'], capture_output=True, text=True, timeout=5)
        if result.returncode == 0 and result.stdout.strip() != boot:
            break
        time.sleep(2)
    assert result.returncode == 0 and result.stdout.strip() != boot, 'reboot reconnect failed'


def test_soak(ssh, unit):
    """T3 keeps answering while several agent scopes run heavy jobs, with many
    worktrees, and the recovery jobs run on their own schedule: the T3 local API
    is probed every second and the series is the evidence. Fails on any probe
    above two seconds or unanswered, any restart by the watchdog and any stop
    that needed SIGKILL."""
    kind = 'desktop' if unit == APP else 'headless'
    seconds = SOAK_SECONDS
    for name, text in (('soak-probe.py', soak_fixture.PROBE), ('soak-load.py', soak_fixture.LOAD),
                       ('soak-worktrees.sh', soak_fixture.WORKTREE_SCRIPT)):
        run(ssh + [f'cat > {name}'], input=text)
    run(ssh + ['bash soak-worktrees.sh'])
    cpus = int(run(ssh + ['nproc']).stdout)
    run(ssh + ['sudo systemctl start personal-fleet-disk-gc.service || true'])
    started = int(run(ssh + ['date +%s']).stdout)
    # The probe starts first so that the load is measured from its first second.
    run(ssh + [f'nohup python3 soak-probe.py {seconds} > /dev/null 2>&1 &'])
    # Ordinary agents use a thread slice. Terminal jobs use the aggregate
    # slice directly, so their uncached reads compete under the same io.max.
    jobs = ['cpu'] * (2 * cpus) + ['memory', 'io', 'read', 'read']
    for number, job in enumerate(jobs):
        slice_name = AGENTS if job in ('io', 'read') else THREAD
        run(ssh + [f'XDG_RUNTIME_DIR=/run/user/1000 nohup systemd-run --user --scope --quiet --slice={slice_name}.slice '
                   f'--unit=t3code-soak-{number} python3 soak-load.py {job} > /dev/null 2>&1 &'])
    end = time.monotonic() + seconds
    next_maintenance = 0
    ssh_probes = []
    while (began := time.monotonic()) < end:
        if began >= next_maintenance:
            user(ssh, 'systemctl --user start --no-block personal-worker-wip-guard.service')
            subprocess.run(ssh + ['sudo systemctl start --no-block personal-fleet-disk-gc.service'], capture_output=True, timeout=30)
            next_maintenance = began + 60
        began = time.monotonic()
        try:
            probe = subprocess.run(ssh + ['printf responsive'], capture_output=True, text=True, timeout=5)
            ok = probe.returncode == 0 and probe.stdout == 'responsive'
        except subprocess.TimeoutExpired:
            ok = False
        ssh_probes.append({'t': int(time.time()), 'seconds': round(time.monotonic() - began, 3), 'ok': ok})
        time.sleep(max(0, min(10 - (time.monotonic() - began), end - time.monotonic())))
    (ROOT / f'soak-ssh-{kind}.json').write_text(json.dumps(ssh_probes))
    time.sleep(15)
    user(ssh, "systemctl --user stop 't3code-soak-*.scope' || true")
    probes = soak_fixture.read_ndjson(run(ssh + ['cat soak-probes.ndjson']).stdout)
    pressure = run(ssh + ['cat soak-pressure.ndjson']).stdout
    (ROOT / f'soak-probes-{kind}.ndjson').write_text(''.join(json.dumps(row) + '\n' for row in probes))
    (ROOT / f'soak-pressure-{kind}.ndjson').write_text(pressure)
    watchdog = subprocess.run(ssh + ['cat ~/.local/state/personal/t3-watchdog.ndjson'], capture_output=True, text=True, timeout=30).stdout
    journal = user(ssh, f"journalctl --user --unit={unit} --since=@{started} --no-pager --output=cat").stdout
    (ROOT / f'soak-journal-{kind}.log').write_text(journal)
    problems = soak_fixture.analyze(probes, soak_fixture.count_restarts(watchdog, started), soak_fixture.count_kills(journal))
    if not ssh_probes or any(not row['ok'] for row in ssh_probes):
        problems.append('a fresh authenticated SSH command failed or timed out')
    assert not problems, f'the {kind} worker did not keep T3 answering under load: ' + '; '.join(problems)
    slowest = max(row['seconds'] for row in probes)
    print(f'{kind} worker soak: {len(probes)} probes in {seconds} s under {len(jobs)} agent scopes and {soak_fixture.WORKTREES} worktrees, slowest {slowest:.2f} s, no restart, no SIGKILL', flush=True)


def test_headless(ssh):
    """A headless worker on a stock server image: the pinned T3 server as a
    lingering user service (t3-headless.yml), recovered by the timer."""
    version, server_sha, _ = pins()
    name = f't3-{version}-linux-x64'
    archive = ROOT / f'{name}.tar.gz'
    download(f'https://github.com/pingdotgg/t3code/releases/download/v{version}/{name}.tar.gz', archive, server_sha)
    tools = f'{HOME}/.local/share/personal/tools'
    subprocess.run(ssh + [f'mkdir -p {tools} && cat > {tools}/{name}.tar.gz'], input=archive.read_bytes(), capture_output=True, check=True, timeout=300)
    run(ssh + [f'tar -xzf {tools}/{name}.tar.gz -C {tools} && {tools}/{name}/t3 --version'])
    server = f'{tools}/{name}/t3'
    # The plays read the revision's scripts from development_source.
    run(ssh + ['mkdir -p source/ansible && ln -sfn ~/baseline source/ansible/ubuntu'])
    run(ssh + ['! command -v gdm3 && ! test -e /etc/gdm3/custom.conf'])
    play(ssh, 't3-policy.yml', t3_executable=server)
    first = play(ssh, 't3-headless.yml', t3_server_path=server)
    (ROOT / 't3-headless-first.log').write_text(first.stdout + first.stderr)
    wait_for(ssh, answers(SERVER), 60, 'the headless T3 server did not answer its local API')
    run(ssh + ['printf preserved > ~/.t3/fleet-test-preserved'])
    pid = main_pid(ssh, SERVER)
    repeat = play(ssh, 't3-headless.yml', t3_server_path=server)
    (ROOT / 't3-headless-repeat.log').write_text(repeat.stdout + repeat.stderr)
    assert 'changed=0' in repeat.stdout, 'a second t3-headless.yml run changed the worker'
    assert main_pid(ssh, SERVER) == pid, 'the T3 server restarted on a no-change run'
    play(ssh, 'recovery.yml', t3_unit=SERVER)
    user(ssh, 'systemctl --user is-active personal-worker-recovery.timer')
    test_headless_agents(ssh, server)
    pid = main_pid(ssh, SERVER)
    # A killed process is restarted by its own unit (Restart=always) ...
    user(ssh, f'systemctl --user kill -s SIGKILL {SERVER}')
    wait_for(ssh, answers(SERVER), 60, 'the killed T3 server was not restarted')
    assert main_pid(ssh, SERVER) != pid, 'the killed T3 server process was not replaced'
    # ... and a stopped one by the recovery timer: every minute, the
    # documented bound, plus one run of the health script.
    user(ssh, f'systemctl --user stop {SERVER}')
    took = wait_for(ssh, answers(SERVER), 150, 'the recovery timer did not start the stopped T3 server')
    print(f'headless T3 server: no-op, killed process restarted, stopped server started by the timer in {took:.0f} s', flush=True)
    return {'server': server, 'version': version}


# What T3 does to start an agent, from the environment of its own process:
# `systemd-run --user --scope` into the agents slice. Run in the guest with the
# environment of the server's main process (argv: its PID, then the command),
# so that what the unit hands its children is what is proven sufficient.
IN_SERVER_ENVIRONMENT = '''import os, sys
environment = dict(entry.split('=', 1) for entry in open(f'/proc/{sys.argv[1]}/environ').read().split('\\0') if '=' in entry)
os.execvpe(sys.argv[2], sys.argv[2:], environment)
'''
SCOPE_DESCRIPTION = '''p=$(cut -d: -f3 /proc/self/cgroup); echo "$p"; cat /sys/fs/cgroup$p/memory.high'''


def server_reserve(ssh, unit_pid):
    """The reserve of the cgroup the T3 listener runs in (worker:t3-protection
    reads the same files): cpu.weight, io.weight and memory.low."""
    group = run(ssh + [f"sed -n 's/^0:://p' /proc/{unit_pid}/cgroup"]).stdout.strip()
    values = run(ssh + [f'cd /sys/fs/cgroup{group} && cat cpu.weight io.weight memory.low']).stdout.splitlines()
    return group, values


def test_headless_agents(ssh, server):
    """What the issue asks to hold for a worker that runs the server as
    t3code-headless.service: an agent scope started with the server's own
    environment lands in the agents slice, under the managed limits, where the
    pressure guard looks; it is not part of the server's cgroup, so restarting
    the server leaves it running; the web profile's headless browser launches
    from that environment; the pinned CLI mints a pairing code; and the idle
    probe reads the server's state."""
    run(ssh + ['cat > in-server-environment.py'], input=IN_SERVER_ENVIRONMENT)
    pid = main_pid(ssh, SERVER)
    unit_group = user(ssh, f'systemctl --user show {SERVER} -p ControlGroup --value').stdout.strip()
    assert unit_group.endswith('/app.slice/' + SERVER), unit_group
    # The listener sits in the unit's own cgroup, with the reserve the unit declares
    # (the unit delegates nothing: it has no renderers to bound).
    group, (cpu, _io, memory) = server_reserve(ssh, pid)
    assert group == unit_group, (group, unit_group)
    assert int(cpu) >= 1000 and int(memory) > 0, f'the headless server has no CPU and memory reserve: {cpu} {memory}'
    scope = ['python3', 'in-server-environment.py', pid, 'systemd-run', '--user', '--scope', '--quiet', '--collect',
             '--slice=app-t3code-agents.slice']
    described = run(ssh + [' '.join(scope + ['--unit=t3code-headless-describe', 'sh', '-c', f"'{SCOPE_DESCRIPTION}'"])]).stdout.split()
    group, high = described
    assert group.endswith('/app-t3code-agents.slice/t3code-headless-describe.scope'), group
    assert high.isdigit() and int(high) > 0, f'the scope of an agent is not bounded by the managed limits: memory.high is {high}'
    # The pressure guard reads this tree: it exists for the user manager of the server.
    tree = f'/sys/fs/cgroup{group.rsplit("/", 1)[0]}'
    guard = run(ssh + ['systemctl cat personal-fleet-pressure-guard.service']).stdout
    assert f'--agent-tree {tree} ' in guard, (tree, guard)
    # A scope outlives a restart of the server: it is not in the server's cgroup.
    run(ssh + ['nohup ' + ' '.join(scope + ['--unit=t3code-headless-survivor', 'sleep', '600']) + ' > /dev/null 2>&1 &'])
    wait_for(ssh, 'XDG_RUNTIME_DIR=/run/user/1000 systemctl --user is-active --quiet t3code-headless-survivor.scope', 30, 'the agent scope did not start')
    survivor = user(ssh, 'systemctl --user show t3code-headless-survivor.scope -p MainPID --value').stdout.strip()
    user(ssh, f'systemctl --user restart {SERVER}')
    wait_for(ssh, answers(SERVER), 60, 'the restarted headless T3 server did not answer its local API')
    restarted_pid = main_pid(ssh, SERVER)
    assert restarted_pid != pid, 'the server was not restarted'
    assert user(ssh, 'systemctl --user show t3code-headless-survivor.scope -p MainPID --value').stdout.strip() == survivor, 'restarting the server ended an agent scope'
    user(ssh, 'systemctl --user stop t3code-headless-survivor.scope')
    # Agents' browser tests need no desktop: the pinned headless shell the web profile
    # installs loads a page with the environment of the server and no display.
    browser = run(ssh + ['ls /opt/personal-fleet/browser/*/*/chrome-headless-shell']).stdout.split()[0]
    page = run(ssh + [f'python3 in-server-environment.py {restarted_pid} {browser} --headless --no-sandbox --disable-gpu --dump-dom about:blank']).stdout
    assert '<html' in page, page
    # Pairing: the manager has the worker mint a code with the pinned CLI over SSH
    # (src/t3/mesh.ts, src/t3/peer-link.ts); the server answers it as the desktop app does.
    minted = json.loads(run(ssh + [f'{server} auth pairing create --json --ttl 5m --label homelab-vm']).stdout)
    assert minted, 'the headless server minted no pairing code'
    # The idle probe the recovery timer and the plays use reads the server's state
    # (exit 0: no agent turn runs; unreadable would count as busy and defer every restart).
    wait_for(ssh, 'python3 -I -B /usr/local/lib/personal-fleet/t3-idle.py --state ~/.t3/userdata/statev2.sqlite', 60,
             'the idle probe cannot read the state of the headless server')
    print('headless T3 server: agent scopes started from its environment land in the agents slice under the managed limits and survive its restart; the idle probe reads its state', flush=True)


def after_headless_reboot(ssh, t3):
    """After a reboot nobody has logged in to: the server started with the
    user manager, before the SSH session that checks it."""
    wait_for(ssh, answers(SERVER), 120, 'the headless T3 server did not start after a reboot')
    started = int(user(ssh, f'systemctl --user show {SERVER} -p ActiveEnterTimestampMonotonic --value').stdout.strip())
    session = int(run(ssh + ['loginctl show-session "$XDG_SESSION_ID" -p TimestampMonotonic --value']).stdout.strip())
    assert 0 < started < session, 'the T3 server was not started before anyone logged in'
    run(ssh + ['test "$(loginctl show-user fleettest -p Linger --value)" = yes && test "$(cat ~/.t3/fleet-test-preserved)" = preserved'])
    for _ in range(30):
        policy = run(ssh + [f'{t3["server"]} policy show']).stdout
        if 'loaded this policy.' in policy:
            break
        time.sleep(1)
    (ROOT / 't3-policy-check.log').write_text(policy)
    assert 'loaded this policy.' in policy, 'running T3 did not load managed update policy'
    # The user manager hands io down after a boot: the whole reserve is there.
    _group, (cpu, io, memory) = server_reserve(ssh, main_pid(ssh, SERVER))
    assert int(cpu) >= 1000 and io.strip() == 'default 1000' and int(memory) > 0, f'the headless server has not its reserve after a boot: {cpu} {io} {memory}'
    print('headless T3 server started at boot with nobody logged in and loaded the managed policy', flush=True)


def test_desktop(ssh, t3):
    """Opt-in: the same worker switched to the desktop session keeps ~/.t3,
    runs the desktop app in the auto-login session after a reboot, and the
    recovery timer starts a stopped app."""
    version, _, desktop_sha = pins()
    name = f'T3-Code-{version}-amd64.deb'
    package = ROOT / name
    download(f'https://github.com/pingdotgg/t3code/releases/download/v{version}/{name}', package, desktop_sha)
    print('Installing the graphical desktop in the disposable guest', flush=True)
    run(ssh + ['sudo DEBIAN_FRONTEND=noninteractive apt-get install --yes ubuntu-desktop-minimal'])
    print('Graphical desktop installed; switching the guest to desktop T3', flush=True)
    desktop = dict(t3_desktop_url=f'https://github.com/pingdotgg/t3code/releases/download/v{version}/{name}', t3_desktop_name=name, t3_desktop_sha256=desktop_sha)
    applied = play(ssh, 't3-desktop.yml', **desktop)
    (ROOT / 't3-desktop-first.log').write_text(applied.stdout + applied.stderr)
    run(ssh + [f'! test -e ~/.config/systemd/user/{SERVER} && test "$(cat ~/.t3/fleet-test-preserved)" = preserved'])
    # The app serves on loopback only whatever its desktop settings say.
    run(ssh + ['mkdir -p ~/.t3/userdata && echo \'{"serverExposureMode": "network-accessible"}\' > ~/.t3/userdata/desktop-settings.json'])
    reboot(ssh)
    wait_for(ssh, answers(APP), 300, 'the desktop app did not start in the auto-login session after a reboot')
    run(ssh + ['test "$(ss -H -l -n -t "sport = :3773" | awk \'{print $4}\' | sort -u)" = 127.0.0.1:3773'])
    # As converge does: recovery only once the app runs, which a desktop
    # worker does only after the reboot into its graphical session.
    play(ssh, 'recovery.yml')
    group = user(ssh, f'systemctl --user show {APP} -p ControlGroup --value').stdout.strip()
    renderers = '/sys/fs/cgroup' + group + '/renderers'
    wait_for(ssh, f'grep -q "[0-9]" {renderers}/cgroup.procs', 150,
             'desktop recovery did not place renderers in their own cgroup')
    policy = json.loads(Path('/workspace/ansible/ubuntu/policy.json').read_text())
    ceiling = policy['resourceSafety']['rendererMaxMiB'] * 1024**2
    run(ssh + [f'test "$(cat {renderers}/memory.max)" = {ceiling}'])
    # Reproduce a manually launched Electron app owning the socket in a
    # graphical application scope. The transient service supplies the
    # graphical environment. GNOME names the new scope after the actual PID.
    user(ssh, f'systemctl --user stop personal-worker-recovery.timer {APP}')
    run(ssh + ['python3 -'], input="""import json
from pathlib import Path
path = Path.home() / '.t3/userdata/desktop-settings.json'
settings = json.loads(path.read_text())
settings['serverExposureMode'] = 'network-accessible'
path.write_text(json.dumps(settings))
""")
    user(ssh, 'systemd-run --user --quiet --unit=fixture-desktop "/opt/T3 Code (Nightly)/t3code" --ozone-platform=x11')
    owner = 'python3 -I -B /usr/local/lib/personal-fleet/t3-listener.py'
    wait_for(ssh, f'{owner} | grep -Eq "^app-com[.]t3tools[.]T3Code-.*[.]scope$"', 120, 'unmanaged app did not acquire the listener')
    scope = run(ssh + [owner]).stdout.strip()
    # Use a disposable activity database so the application can continue to
    # own its real state. Both actors inspect a real listener and systemd scope.
    run(ssh + ['mkdir -p busy/userdata && python3 -'], input="""import sqlite3
with sqlite3.connect('busy/userdata/statev2.sqlite') as db:
    db.execute("CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (status TEXT)")
    db.execute("DELETE FROM orchestration_v2_projection_runs")
    db.execute("INSERT INTO orchestration_v2_projection_runs VALUES ('running')")
""")
    health = 'T3CODE_HOME=$HOME/busy /bin/sh /usr/local/lib/personal-fleet/t3-health.sh'
    marker = '/run/user/1000/personal-t3-restart-pending'
    assert 'T3_DESKTOP_UNMANAGED' in user(ssh, health + '; test $? -eq 1').stdout
    assert 'T3_RESTART_PENDING' in user(ssh, health + ' --apply').stdout
    first_deferred = run(ssh + [f'cat {marker}']).stdout
    user(ssh, health + ' --apply')
    assert run(ssh + [f'cat {marker}']).stdout == first_deferred
    run(ssh + [f'test "$({owner})" = {scope}'])
    # A tick leaves the standalone app alone even when it has become idle.
    user(ssh, 'systemctl --user start personal-worker-recovery.service; test $? -eq 1')
    run(ssh + [f'test "$({owner})" = {scope}'])
    play(ssh, 't3-desktop.yml', **desktop)
    wait_for(ssh, answers(APP), 150, 'managed app did not take over the idle desktop')
    pid = main_pid(ssh, APP)
    for _ in range(2):
        play(ssh, 't3-desktop.yml', **desktop)
    user(ssh, 'systemctl --user start personal-worker-recovery.service')
    assert pid != '0' and main_pid(ssh, APP) == pid
    run(ssh + [f'test "$({owner})" = managed && {answers(APP)}'])
    properties = user(ssh, f'systemctl --user show {APP} -p UnitFileState -p Restart -p NRestarts').stdout.splitlines()
    assert {'UnitFileState=enabled', 'Restart=always', 'NRestarts=0'} <= set(properties)
    assert exposure(ssh, publicSsh=True)['status'] == 'pass'

    # The recovery check may see the app stopping and start it again, which
    # cancels the stop job: that is the recovery this measures.
    user(ssh, f'systemctl --user stop {APP} 2>&1 | grep -v "^Job for {APP} canceled" || true')
    took = wait_for(ssh, answers(APP), 150, 'the recovery timer did not start the stopped desktop app')
    run(ssh + ['test "$(cat ~/.t3/fleet-test-preserved)" = preserved'])
    print(f'desktop T3 app: switched from headless keeping ~/.t3, auto-login after reboot, stopped app started by the timer in {took:.0f} s', flush=True)



def assert_login_keyring_locked(ssh):
    # Read the running Secret Service on the graphical user's bus. SSH does
    # not reliably inherit that bus address, and the probe must not activate
    # a replacement service while GNOME is still starting.
    property_get = ('busctl --address=unix:path=/run/user/1000/bus --auto-start=no --timeout=3s '
                    'call org.freedesktop.secrets /org/freedesktop/secrets/collection/login '
                    'org.freedesktop.DBus.Properties Get ss org.freedesktop.Secret.Collection Locked')
    deadline = time.monotonic() + 30
    while True:
        observed = subprocess.run(ssh + [property_get], capture_output=True, text=True, timeout=10)
        if observed.returncode == 0:
            assert observed.stdout.strip() == 'v b true', 'unrelated login keyring was unlocked'
            return
        if time.monotonic() >= deadline:
            (ROOT / 'last-failure.log').write_text(observed.stderr)
            raise AssertionError('login keyring metadata unavailable on the desktop user bus')
        time.sleep(1)


def run_rdp_control(ssh, command, password, phase):
    # The guest reports its last stage and a bounded client log on exit.
    # Redact before writing any subprocess output to the artifact.
    try:
        result = subprocess.run(ssh + [command], capture_output=True, text=True, timeout=110)
        if result.returncode == 0:
            return
        status = f'exit {result.returncode}'
        output = result.stdout + result.stderr
    except subprocess.TimeoutExpired as expired:
        status = 'SSH command timed out'
        output = b''.join(part or b'' for part in (expired.stdout, expired.stderr)).decode(errors='replace')
    diagnostic = output.replace(password, '[redacted]')
    (ROOT / 'last-failure.log').write_text(f'RDP control after {phase}: {status}\n{diagnostic[-12288:]}')
    raise AssertionError(f'RDP control after {phase}: {status}; inspect private artifact last-failure.log')


def test_screen_sharing(ssh, cut_power):
    """Use a full RDP client against the disposable auto-login desktop."""
    import secrets
    password = secrets.token_urlsafe(32)
    config = variables(rdp_host='desktop.example.test', rdp_port=TAILNET_ONLY_PORT,
                       rdp_password=password)
    # The fixture password travels only over stdin and in owner-only files
    # inside the disposable guest. Neither ssh nor the client receives it in argv.
    run(ssh + ['umask 077; cat > rdp-vars.json'], input=config)
    run(ssh + ['umask 077; cat > rdp-password'], input=password + '\n')
    apply = 'cd baseline && ansible-playbook screen-sharing.yml --extra-vars @../rdp-vars.json'
    print('Configuring RDP and installing the disposable client', flush=True)
    run(ssh + [apply])
    run(ssh + ['sudo apt-get install -y freerdp3-x11 xvfb xdotool xauth'])
    probe = Path('/workspace/bootstrap/rdp-probe.py').read_text()
    run(ssh + ['cat > rdp-probe.py'], input=probe)
    cert_probe = f'python3 rdp-probe.py 127.0.0.1 {TAILNET_ONLY_PORT}'
    wait_for(ssh, cert_probe, 45, 'RDP did not negotiate TLS')
    fingerprint = run(ssh + [cert_probe]).stdout.strip()
    run(ssh + ['systemctl --user stop gnome-remote-desktop.service && gsettings set org.gnome.desktop.remote-desktop.rdp port 3397'])
    run(ssh + [apply])
    run(ssh + [apply])
    # Observe the compositor's actual pointer in the disposable session.
    # This works with a keyring prompt on screen: authentication and control
    # must succeed while unrelated login secrets stay locked.
    extension = '.local/share/gnome-shell/extensions/rdp-observer@example.test'
    major = run(ssh + ['gnome-shell --version']).stdout.split()[-1].split('.')[0]
    run(ssh + [f'mkdir -p {extension} && cat > {extension}/metadata.json'],
        input=json.dumps({'uuid': 'rdp-observer@example.test', 'name': 'Test pointer observer',
                          'description': 'Disposable RDP control test', 'shell-version': [major]}))
    run(ssh + [f'cat > {extension}/extension.js'], input="""import GLib from 'gi://GLib';
export default class Observer {
    enable() {
        this.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            const [x, y] = global.get_pointer();
            GLib.file_set_contents(GLib.get_user_runtime_dir() + '/rdp-pointer', x + ' ' + y);
            return GLib.SOURCE_CONTINUE;
        });
    }
    disable() { GLib.Source.remove(this.timer); }
}
""")
    # Keep Ubuntu's GNOME Secret portal active so the test proves T3 Code does
    # not trigger a synchronous login keyring unlock prompt that stalls GNOME
    # Remote Desktop's lookup in the separate session collection.
    run(ssh + ["""set -eu
test ! -e "${XDG_CONFIG_HOME:-$HOME/.config}/xdg-desktop-portal/portals.conf"
grep -qx 'org.freedesktop.impl.portal.Secret=gnome-keyring;' /usr/share/xdg-desktop-portal/gnome-portals.conf
"""])
    # PAM's login mode creates an encrypted collection in a private session.
    # Only the saved collection goes into the desktop that will auto-login.
    run(ssh + ["""set -eu
seed=$(mktemp -d)
trap 'rm -rf "$seed"' EXIT
mkdir -m 700 "$seed/run"
unset GNOME_KEYRING_CONTROL
XDG_DATA_HOME="$seed" XDG_RUNTIME_DIR="$seed/run" dbus-run-session -- sh -ec '
    gnome-keyring-daemon --login >/dev/null
    gnome-keyring-daemon --start --components=secrets >/dev/null
'
install -Dm 600 "$seed/keyrings/login.keyring" "${XDG_DATA_HOME:-$HOME/.local/share}/keyrings/login.keyring"
"""], input=secrets.token_urlsafe(32))
    for unclean in (False, True):
        phase = 'unclean power cycle' if unclean else 'reboot'
        print(f'Checking RDP desktop recovery after {phase}', flush=True)
        if unclean:
            previous_boot = boot_id(ssh)
            cut_power()
            after_unclean_boot(ssh, APP, previous_boot)
        else:
            reboot(ssh)
        wait_for(ssh, cert_probe, 90, 'RDP did not recover unattended')
        assert run(ssh + [cert_probe]).stdout.strip() == fingerprint
        assert holds_tailnet_only(ssh)
        assert_login_keyring_locked(ssh)
        # Launch the client on a separate X display. Move the pointer through
        # that client and observe its effect on the shared GNOME desktop.
        run_rdp_control(ssh, f"""set -eu
umask 077
printf '%s\n' 'RDP stage: enable pointer observer'
gnome-extensions enable rdp-observer@example.test
export RDP_PIN={fingerprint.replace(':', '')}
printf '%s\n' 'RDP stage: start Xvfb'
timeout --kill-after=5s 95s xvfb-run -a bash -se <<'CLIENT'
stage='locate FreeRDP'
pid=
log=$(mktemp)
cleanup() {{
  status=$?
  if test -n "$pid"; then
    kill "$pid" 2>/dev/null || true
  fi
  if test "$status" -ne 0; then
    printf 'RDP stage failed: %s (exit %s)\n' "$stage" "$status" >&2
    # Drop a truncated first line before redaction on the host, so the
    # excerpt cannot start partway through a credential.
    if test "$(wc -c < "$log")" -gt 8192; then
      tail -c 8192 "$log" | sed '1d' >&2
    else
      cat "$log" >&2
    fi
  fi
  rm -f "$log"
}}
trap cleanup EXIT
trap 'exit 124' TERM
client=$(command -v xfreerdp3 || command -v xfreerdp)
stage='wait for FreeRDP window'
"$client" /v:127.0.0.1:{TAILNET_ONLY_PORT} /u:fleettest /from-stdin:force /cert:fingerprint:sha256:$RDP_PIN <rdp-password >"$log" 2>&1 &
pid=$!
for i in $(seq 1 45); do
  window=$(xdotool search --onlyvisible --pid "$pid" 2>/dev/null | head -1)
  test -z "$window" || break
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" || exit "$?"
    exit 1
  fi
  sleep 1
done
test -n "$window"
stage='focus the FreeRDP window'
timeout 5s xdotool windowfocus --sync "$window"
# Move the pointer on the shared desktop before and after the manager's probe.
move_pointer() {{
  for i in $(seq 1 20); do
    xdotool mousemove --window "$window" "$1" "$2"
    sleep 0.3
    test "$(cat "$XDG_RUNTIME_DIR/rdp-pointer" 2>/dev/null)" != "$1 $2" || return 0
    kill -0 "$pid"
  done
  return 1
}}
stage='observe remote pointer before the TLS probe'
move_pointer 140 170
stage='run the TLS probe with a connected client'
python3 rdp-probe.py 127.0.0.1 {TAILNET_ONLY_PORT} >/dev/null
stage='observe remote pointer after the TLS probe'
move_pointer 230 250
kill -0 "$pid"
CLIENT""", password, phase)
        assert_login_keyring_locked(ssh)
    print('RDP desktop control verified after drift repair, reboot and unclean power cycle with the login keyring locked; the TLS probe preserved the connected client', flush=True)


def holds_tailnet_only(ssh):
    """Whether the loaded table drops the declared port in its input chain
    under the tailnet-only mark, read from the kernel and not from the file."""
    table = json.loads(run(ssh + ['sudo nft -j list table inet personal_fleet']).stdout)['nftables']
    for rule in (item['rule'] for item in table if 'rule' in item):
        if rule.get('comment') != 'tailnet-only' or rule.get('chain') != 'input':
            continue
        matches = [part['match'] for part in rule['expr'] if 'match' in part]
        if len(matches) == 1 and matches[0]['left'] == {'payload': {'protocol': 'tcp', 'field': 'dport'}} and matches[0]['right'] == TAILNET_ONLY_PORT and any('drop' in part for part in rule['expr']):
            return True
    return False


def listen(ssh, unit, ports):
    """A fixture service that listens on every IPv4 address, as a service
    that cannot bind one address does, and greets whoever reaches it."""
    script = f"""import selectors, socket, sys
waiting = selectors.DefaultSelector()
for port in sys.argv[1:]:
    listener = socket.socket()
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(('0.0.0.0', int(port)))
    listener.listen()
    waiting.register(listener, selectors.EVENT_READ)
while True:
    for key, _ in waiting.select():
        connection, _ = key.fileobj.accept()
        connection.sendall(b'{BANNER}\\n')
        connection.close()
"""
    subprocess.run(ssh + ['cat > exposure-fixture.py'], input=script.encode(), capture_output=True, check=True, timeout=60)
    user(ssh, f'systemd-run --user --unit={unit} /usr/bin/python3 -I -B {HOME}/exposure-fixture.py ' + ' '.join(str(port) for port in ports))
    for port in ports:
        wait_for(ssh, f'ss -H -l -n -t "sport = :{port}" | grep -q "0.0.0.0:{port}"', 30, f'the fixture did not listen on port {port}')


def exposure(ssh, **declared):
    """worker:exposure, the production check, run in the guest under a policy."""
    return json.loads(run(ssh + ['./verify exposure'], input=json.dumps({**EXPOSURE, **declared})).stdout)['check']


def greeted(port):
    """Whether the fixture answers on the guest's network interface: QEMU
    forwards the port from this container, so the connection arrives from
    outside the guest and outside any tailnet. QEMU accepts the connection
    itself, so only the fixture's greeting shows the guest let it in."""
    try:
        with socket.create_connection(('127.0.0.1', port), timeout=10) as connection:
            connection.settimeout(10)
            return connection.recv(64).decode(errors='replace').strip() == BANNER
    except OSError:
        return False


def test_exposure(ssh):
    """A port declared in exposure.tailnetOnlyPorts on a booted machine: the
    production check passes for a listener on every address only because the
    loaded rule holds the port, and the port is closed on the guest's network
    interface. The default policy of the table would close it there alone;
    that the rule also closes it to containers is not shown here."""
    fixture = 'homelab-exposure-fixture.service'
    unsynced = 'homelab-exposure-unsynced.service'
    held = f'tcp 0.0.0.0:{TAILNET_ONLY_PORT} ({fixture})'
    listen(ssh, fixture, [TAILNET_ONLY_PORT, PUBLIC_PORT])
    try:
        # This guest has no tailnet, so the play kept SSH open and the check
        # says so. It is the only fault: the listeners are no part of it.
        check = exposure(ssh)
        assert check['status'] == 'fail' and check['summary'] == 'WORKER_PUBLIC_SSH_UNDECLARED', f'worker:exposure under the declared policy: {check["status"]}: {check["summary"]}'
        # With that one fact declared, as break-glass access would be:
        check = exposure(ssh, publicSsh=True)
        assert check['status'] == 'pass' and check['summary'].endswith(f'Its tailnet-only rules hold to loopback and the tailnet: {held}.'), f'worker:exposure did not pass for the listener on the tailnet-only port: {check["status"]}: {check["summary"]}'
        # Without the declaration the same listener is reported ...
        check = exposure(ssh, publicSsh=True, tailnetOnlyPorts=[])
        assert check['status'] == 'warn' and check['summary'] == f'WORKER_LISTENER_UNRESTRICTED {held}', f'worker:exposure for an undeclared listener: {check["status"]}: {check["summary"]}'
        # ... and a declared port passes by its loaded rule, not by being declared.
        listen(ssh, unsynced, [UNSYNCED_PORT])
        try:
            check = exposure(ssh, publicSsh=True, tailnetOnlyPorts=[*EXPOSURE['tailnetOnlyPorts'], {'protocol': 'tcp', 'port': UNSYNCED_PORT}])
            assert check['status'] == 'fail' and check['summary'] == f'WORKER_TAILNET_ONLY_RULE_MISSING tcp 0.0.0.0:{UNSYNCED_PORT} ({unsynced})', f'worker:exposure for a declared port with no loaded rule: {check["status"]}: {check["summary"]}'
        finally:
            subprocess.run(ssh + [f'XDG_RUNTIME_DIR=/run/user/1000 systemctl --user stop {unsynced}'], capture_output=True, timeout=20)
        # Loopback reaches the service; the network interface does not, while
        # the public port beside it, served by the same process, answers.
        run(ssh + [f'test "$(timeout 10 head -n 1 < /dev/tcp/127.0.0.1/{TAILNET_ONLY_PORT})" = {BANNER}'])
        assert greeted(PUBLIC_PORT), 'the public port did not answer on the guest network interface: the control connection failed'
        assert not greeted(TAILNET_ONLY_PORT), 'the tailnet-only port answered on the guest network interface'
    finally:
        subprocess.run(ssh + [f'XDG_RUNTIME_DIR=/run/user/1000 systemctl --user stop {fixture}'], capture_output=True, timeout=20)
    print('tailnet-only port: rule loaded at boot, worker:exposure passes for a listener on every address, closed on the network interface', flush=True)


def test_drift(ssh, command):
    # Disposable guest fault injection only. Repair uses the unchanged tracked
    # baseline, never a production one-off edit.
    run(ssh + ["sudo systemctl unmask sleep.target && printf '# Managed by personal Fleet; injected fixture drift\\nAllowTcpForwarding no\\n' | sudo tee /etc/ssh/sshd_config.d/60-personal-fleet.conf >/dev/null"])
    repaired = run(ssh + [command])
    (ROOT / 'drift-repair.log').write_text(repaired.stdout)
    run(ssh + ['test "$(systemctl is-enabled sleep.target)" = masked && sudo sshd -T | grep -qx "allowtcpforwarding yes"'])
    repeated = run(ssh + [command])
    (ROOT / 'drift-repeat.log').write_text(repeated.stdout + repeated.stderr)
    assert 'changed=0' in repeated.stdout, 'repaired baseline did not converge'
    # Simulate a resource-policy rejection without filling a disk or killing work.
    low_disk = subprocess.run(ssh + [command + ' --extra-vars \'{"worker_minimum_free_disk_mib":1000000000}\''], capture_output=True, text=True, timeout=120)
    (ROOT / 'capacity-refusal.log').write_text(low_disk.stdout + low_disk.stderr)
    assert low_disk.returncode != 0 and 'RESOURCE_CAPACITY_REQUIRED' in low_disk.stdout
    print('source-owned sleep/SSH drift repaired; injected capacity refusal preserved work', flush=True)


def test_agent(ssh):
    # No tailnet/production contact: this explicit fault fixture maps the private
    # hub name to guest loopback with no TLS listener. Service health is NOT
    # authenticated connection or fresh-metrics acceptance.
    run(ssh + ["grep -q 'fixture.fixture.ts.net' /etc/hosts || printf '127.0.0.1 fixture.fixture.ts.net\\n' | sudo tee -a /etc/hosts >/dev/null"])
    variables = json.dumps({'beszel_node': 'fixture-node', 'beszel_hub_url': 'https://fixture.fixture.ts.net:8443', 'beszel_public_key': (ROOT / 'host.pub').read_text().strip(), 'beszel_agent_token': 'disposable-fixture-not-a-live-credential'})
    # The agent play, with the lock and the unit it reads beside it.
    archive = subprocess.run(['tar', '-C', '/workspace/ansible/monitoring', '--exclude=./tests', '-cf', '-', '.'], capture_output=True, check=True).stdout
    subprocess.run(ssh + ['mkdir -p beszel/monitoring && tar -C beszel/monitoring -xf -'], input=archive, capture_output=True, check=True, timeout=60)
    command = 'cd beszel/monitoring && ~/verify agent'
    first = run(ssh + [command], input=variables)
    (ROOT / 'agent-first.log').write_text(first.stdout + first.stderr)
    pid = run(ssh + ['systemctl show beszel-agent.service --property=MainPID --value']).stdout.strip()
    second = run(ssh + [command], input=variables)
    (ROOT / 'agent-repeat.log').write_text(second.stdout + second.stderr)
    assert 'changed=0' in second.stdout
    assert run(ssh + ['systemctl show beszel-agent.service --property=MainPID --value']).stdout.strip() == pid, 'healthy agent restarted'
    # Repair owned, nonsecret configuration without replacing agent identity.
    run(ssh + ["printf 'HUB_URL=https://drift.fixture.ts.net:8443\\nSYSTEM_NAME=drift-node\\n' | sudo tee /etc/personal-beszel/agent.env >/dev/null"])
    repaired = run(ssh + [command], input=variables)
    (ROOT / 'agent-drift-repair.log').write_text(repaired.stdout + repaired.stderr)
    restored = run(ssh + ['sudo cat /etc/personal-beszel/agent.env']).stdout
    assert restored == 'HUB_URL=https://fixture.fixture.ts.net:8443\nSYSTEM_NAME=fixture-node\n', 'owned agent configuration drift was not repaired'
    repeated = run(ssh + [command], input=variables)
    assert 'changed=0' in repeated.stdout, 'agent drift repair did not converge'
    pid = run(ssh + ['systemctl show beszel-agent.service --property=MainPID --value']).stdout.strip()
    run(ssh + ["printf preserved | sudo tee /var/lib/beszel-agent/fixture-preserved >/dev/null && sudo systemctl kill --signal=SIGKILL beszel-agent.service"])
    for _ in range(30):
        current = run(ssh + ['systemctl show beszel-agent.service --property=MainPID --value']).stdout.strip()
        if current != '0' and current != pid:
            break
        time.sleep(1)
    assert current != '0' and current != pid, 'agent did not recover within restart bound'
    print('native agent no-op and bounded crash recovery passed; hub intentionally unreachable', flush=True)


if __name__ == '__main__':
    main()
