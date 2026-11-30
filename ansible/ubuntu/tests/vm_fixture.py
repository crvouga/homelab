"""Setup gates for disposable VM tests. Nothing here repairs a live machine."""
from pathlib import Path


class FixtureSetupError(RuntimeError):
    pass


def validate_fixture_paths(workspace, artifacts, verification, mode, bootstrap=None):
    workspace, artifacts, verification = map(Path, (workspace, artifacts, verification))
    if mode not in ('baseline', 'bootstrap'):
        raise FixtureSetupError('Unknown VM fixture mode')
    if (artifacts / 'guest.qcow2').exists():
        raise FixtureSetupError('Use a fresh artifact directory; a partially modified guest cannot be reused')
    required = [
        workspace / 'ansible/ubuntu/baseline.yml',
        workspace / 'ansible/ubuntu/policy.json',
        workspace / 'ansible/ubuntu/tests/fixture.yml',
        workspace / 'mise.toml',
        verification / ('bootstrap' if mode == 'bootstrap' else 'verify'),
    ]
    if mode == 'bootstrap':
        if bootstrap is None:
            raise FixtureSetupError('The bootstrap source must be mounted explicitly')
        required += [Path(bootstrap) / name for name in ('revision', 'source.bundle', 'bootstrap.sh')]
    missing = [str(path) for path in required if not path.is_file() or path.stat().st_size == 0]
    if missing:
        raise FixtureSetupError('Missing VM setup files: ' + ', '.join(missing))


def memory_fixture_ready(ssh, run, server, api_command):
    checks = [
        ('fixture files', 'test -s baseline/baseline.yml && test -s baseline/policy.json && test -s pressure-fixture.py && test -s cliproxy/tests/test_model_protocol.py && test -x verify'),
        ('disposable marker', "test \"$(sudo cat /etc/homelab-disposable-vm)\" = homelab-disposable-vm"),
        ('package timers', 'test "$(systemctl is-enabled apt-daily.timer)" = disabled && test "$(systemctl is-enabled apt-daily-upgrade.timer)" = disabled'),
        ('compressed swap', """test "$(swapon --show=NAME,PRIO --noheadings | sort -k2,2nr | head -1 | awk '{print $1}')" = /dev/zram0"""),
        ('memory controller', 'grep -qw memory /sys/fs/cgroup/cgroup.controllers'),
        ('user-service pressure policy', 'test "$(systemctl show user@$(id -u).service -p ManagedOOMMemoryPressure --value)" = auto'),
        ('T3 service', f'systemctl --user is-active --quiet {server}'),
        ('T3 local API', api_command),
    ]
    passed = []
    for label, command in checks:
        try:
            run(ssh + [command])
        except RuntimeError:
            raise FixtureSetupError('Memory verification did not start: fixture not ready: ' + label) from None
        passed.append(label)
    # No lock is removed and no transaction is killed. The fixture play has
    # disabled future scheduled transactions and waited for existing ones.
    command = """sudo python3 -c 'import fcntl
handles = [open(path, "r+") for path in ("/var/lib/dpkg/lock", "/var/lib/dpkg/lock-frontend")]
for handle in handles:
    fcntl.lockf(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)'"""
    try:
        run(ssh + [command])
        audit = run(ssh + ['sudo dpkg --audit'])
        if audit.stdout.strip():
            raise RuntimeError('Package database is not clean')
    except RuntimeError:
        raise FixtureSetupError('Memory verification did not start: package manager is not idle and clean') from None
    return passed + ['package manager idle and clean']
