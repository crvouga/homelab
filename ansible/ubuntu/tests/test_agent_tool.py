"""Memory admission accounting: deterministic synthetic cgroups, no live jobs."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('agent_tool', Path(__file__).parents[1] / 'agent-tool.py')
TOOL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TOOL)


class Admission(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.group = self.root / 'parent' / 'agents'
        self.group.mkdir(parents=True)
        self.proc = self.root / 'proc'
        self.proc.mkdir()
        (self.proc / 'meminfo').write_text('MemAvailable: 1000 kB\n')

    def cap(self, group, maximum, current):
        (group / 'memory.max').write_text(str(maximum))
        (group / 'memory.current').write_text(str(current))

    def test_smallest_ancestor_headroom_wins(self):
        self.cap(self.group, 900000, 100000)
        self.cap(self.group.parent, 500000, 400000)
        self.assertEqual(TOOL.available(self.group, self.proc), 100000)

    def test_unlimited_scope_retains_host_limit(self):
        self.cap(self.group, 'max', 900000)
        self.assertEqual(TOOL.available(self.group, self.proc), 1024000)

    def test_exhausted_ancestor_cannot_grant_memory(self):
        self.cap(self.group, 100, 101)
        self.assertEqual(TOOL.available(self.group, self.proc), 0)

    def test_small_worker_scales_the_envelope(self):
        policy = dict(memoryMiB=4096, reserveMiB=2048, providerReserveMiB=1024)
        self.assertEqual(TOOL.limits(policy, 2048 * 1024 * 1024),
                         (1024 * 1024 * 1024, 512 * 1024 * 1024))

    def test_live_jobs_reserve_unused_hard_cap(self):
        for name, current, populated in [('a', 100, 1), ('b', 300, 1), ('c', 0, 0)]:
            group = self.group / ('homelab-tool-' + name + '.scope')
            group.mkdir()
            (group / 'memory.current').write_text(str(current))
            (group / 'memory.max').write_text('1000')
            (group / 'cgroup.events').write_text('populated ' + str(populated))
        self.assertEqual(TOOL.reserved(self.group, 1000), 1600)

    def test_unrelated_provider_and_jobs_do_not_create_tool_reservations(self):
        (self.group / 't3code-codex-fixture.scope').mkdir()
        self.assertEqual(TOOL.reserved(self.group, 1000), 0)

    def test_small_shell_can_run_when_full_build_reservation_does_not_fit(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant({}, 4096*mib, 2048*mib, 3072*mib, 512*mib), 512*mib)

    def test_grant_preserves_full_cap_when_capacity_is_available(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant({}, 4096*mib, 2048*mib, 8192*mib, 1024*mib), 4096*mib)

    def test_grant_refuses_when_minimum_cannot_fit_after_live_reservations(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant({}, 4096*mib, 2048*mib, 3072*mib, 800*mib), 0)

    def test_smaller_configured_cap_remains_supported(self):
        mib = 1024 * 1024
        self.assertEqual(TOOL.grant({}, 64*mib, 64*mib, 128*mib, 0), 64*mib)

    def test_admitted_jobs_cannot_spend_the_same_headroom_twice(self):
        mib = 1024 * 1024
        first = TOOL.grant({}, 4096*mib, 2048*mib, 3072*mib, 0)
        self.assertEqual(first, 1024*mib)
        self.assertEqual(TOOL.grant({}, 4096*mib, 2048*mib, 3072*mib, first), 0)


@unittest.skipUnless(__import__('os').environ.get('HOMELAB_TEST_SYSTEMD') == '1', 'disposable systemd scopes only when opted in')
class ShellIsolation(unittest.TestCase):
    def test_shell_arguments_exit_status_and_runaway_containment(self):
        import json
        import os
        import subprocess
        import uuid
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = Path(__file__).parents[1]
            (root / 'agent-tool.py').write_text((source / 'agent-tool.py').read_text())
            (root / 'agent-tool-policy.json').write_text(json.dumps(dict(memoryMiB=64, reserveMiB=64, swapMiB=0)))
            hook = root / 'agent-tool.bash'
            hook.write_text((source / 'agent-tool.bash').read_text().replace('/usr/local/lib/personal-fleet-agent-tool/agent-tool.py', str(root / 'agent-tool.py')))
            unit = 't3code-codex-homelab-fixture-' + uuid.uuid4().hex + '.scope'
            # The outer scope stands in for the provider. The inner Bash is
            # admitted exactly as a real Codex tool; its runaway must not kill
            # the outer process or the subsequent quiet command.
            script = '''
import json, os, subprocess, sys
hook = sys.argv[1]
env = dict(os.environ, BASH_ENV=hook)
first = subprocess.run(['/bin/bash', '-lc', 'cat /proc/self/cgroup; printf "%s\\n" "$1"; exit 23', 'fixture', 'space $literal'], env=env, text=True, capture_output=True)
assert first.returncode == 23, first
assert '/homelab-tool-' in first.stdout, first.stdout
assert 'space $literal' in first.stdout, first.stdout
hog = subprocess.run(['/bin/bash', '-lc', 'exec /usr/bin/python3 -c "x=bytearray(256*1024*1024)"'], env=env, capture_output=True)
assert hog.returncode != 0, hog
policy_path = __import__('pathlib').Path(hook).with_name('agent-tool-policy.json')
original = policy_path.read_text()
policy_path.write_text(json.dumps(dict(memoryMiB=1000000, minimumMemoryMiB=1000000, reserveMiB=1000000, providerReserveMiB=0, swapMiB=0)))
refused = subprocess.run(['/bin/bash', '-lc', 'printf must-not-run'], env=env, capture_output=True)
assert refused.returncode == 75 and b'AGENT_TOOL_REFUSED' in refused.stderr and b'must-not-run' not in refused.stdout, refused
policy_path.write_text(original)
quiet = subprocess.run(['/bin/bash', '-lc', 'printf survived'], env=env, capture_output=True)
assert quiet.returncode == 0 and quiet.stdout == b'survived', quiet
print(json.dumps(dict(shell_exit=first.returncode, runaway_exit=hog.returncode, admission_refused=refused.returncode, provider_survived=True)))
'''
            result = subprocess.run(['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit=' + unit, '--slice=app-t3code-agents.slice', '--', '/usr/bin/python3', '-c', script, str(hook)], text=True, capture_output=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(result.stdout)['provider_survived'])
