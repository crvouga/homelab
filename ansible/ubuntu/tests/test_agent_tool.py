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


@unittest.skipUnless(__import__('os').environ.get('HOMELAB_TEST_SYSTEMD') == '1', 'disposable systemd scopes only when opted in')
class HookReach(unittest.TestCase):
    """The T3 units set the hook for every shell under them: only an agent's
    command is isolated, and a worker that cannot admit runs it instead of
    refusing every command."""

    def fixture(self, directory, policy):
        import json
        root = Path(directory)
        source = Path(__file__).parents[1]
        (root / 'agent-tool.py').write_text((source / 'agent-tool.py').read_text())
        (root / 'agent-tool-policy.json').write_text(policy if isinstance(policy, str) else json.dumps(policy))
        hook = root / 'agent-tool.bash'
        hook.write_text((source / 'agent-tool.bash').read_text().replace('/usr/local/lib/personal-fleet-agent-tool/agent-tool.py', str(root / 'agent-tool.py')))
        return hook

    def run_in(self, unit, slice_, hook, command='cat /proc/self/cgroup; printf ran'):
        import os
        import subprocess
        env = dict(os.environ, BASH_ENV=str(hook))
        return subprocess.run(['/usr/bin/systemd-run', '--user', '--scope', '--quiet', '--collect', '--unit=' + unit,
                               '--slice=' + slice_, '--', '/bin/bash', '-c', command],
                              env=env, text=True, capture_output=True, timeout=60)

    def test_terminals_and_shells_outside_the_agent_slice_run_unchanged(self):
        import uuid
        with tempfile.TemporaryDirectory() as directory:
            hook = self.fixture(directory, dict(memoryMiB=64, reserveMiB=64, swapMiB=0))
            for unit, slice_ in (('t3code-terminal-homelab-fixture-%s.scope', 'app-t3code-agents.slice'),
                                 ('homelab-fixture-%s.scope', 'app-homelab-fixture.slice')):
                result = self.run_in(unit % uuid.uuid4().hex, slice_, hook)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertTrue(result.stdout.endswith('ran'), result.stdout)
                self.assertNotIn('/homelab-tool-', result.stdout)
                self.assertEqual(result.stderr, '')

    def test_an_agent_command_runs_when_admission_cannot_be_measured(self):
        import uuid
        with tempfile.TemporaryDirectory() as directory:
            hook = self.fixture(directory, '{not json')
            result = self.run_in('t3code-claude-homelab-fixture-%s.scope' % uuid.uuid4().hex,
                                 'app-t3code-agents.slice', hook, 'printf "%s" "$0"; exit 7')
            self.assertEqual(result.returncode, 7, result.stderr)
            self.assertTrue(result.stdout.endswith('bash'), result.stdout)
            self.assertIn('AGENT_TOOL_UNISOLATED', result.stderr)


class Limits(unittest.TestCase):
    """CPU and tool defaults scale with the worker; nothing else is assumed."""

    policy = {'agentCpu': {'toolPercentOfCores': 25}}

    def test_a_tool_takes_a_quarter_of_the_cores(self):
        self.assertEqual(TOOL.cpu_limits(self.policy, 32, 1), (800, 8))

    def test_jobs_are_shared_by_the_agents_that_run(self):
        self.assertEqual(TOOL.cpu_limits(self.policy, 32, 4), (800, 2))
        self.assertEqual(TOOL.cpu_limits(self.policy, 32, 100), (800, 1))

    def test_a_small_worker_keeps_one_cpu_and_one_job(self):
        self.assertEqual(TOOL.cpu_limits(self.policy, 2, 3), (100, 1))

    def test_defaults_never_replace_what_the_agent_set(self):
        env = TOOL.default_environment({'TURBO_CONCURRENCY': '9', 'GRADLE_OPTS': '-Dorg.gradle.workers.max=7'}, 2)
        self.assertEqual(env['TURBO_CONCURRENCY'], '9')
        self.assertEqual(env['GRADLE_OPTS'], '-Dorg.gradle.workers.max=7')

    def test_defaults_follow_the_job_count(self):
        env = TOOL.default_environment({'GRADLE_OPTS': '-Xmx1g'}, 3)
        self.assertEqual(env['TURBO_CONCURRENCY'], '3')
        self.assertEqual(env['GRADLE_OPTS'], '-Xmx1g -Dorg.gradle.workers.max=3')

    def test_heavy_tools_are_queued_through_exported_functions(self):
        functions = TOOL.heavy_functions(['gradle', 'bun test'])
        self.assertIn('homelab-heavy gradle "$@"', functions['BASH_FUNC_gradle%%'])
        self.assertIn('case "$1" in test) homelab-heavy bun "$@";; *) command bun "$@";; esac', functions['BASH_FUNC_bun%%'])

    def test_several_subcommands_of_one_tool_are_each_queued(self):
        functions = TOOL.heavy_functions(['cargo build', 'cargo test'])
        self.assertIn('case "$1" in build|test) homelab-heavy cargo "$@";; *) command cargo "$@";; esac', functions['BASH_FUNC_cargo%%'])

    def test_the_tool_alone_queues_all_of_it_whatever_the_order(self):
        for names in (['go test', 'go'], ['go', 'go test']):
            self.assertEqual(TOOL.heavy_functions(names)['BASH_FUNC_go%%'], '() {  homelab-heavy go "$@"\n}')

    def test_the_functions_queue_only_the_chosen_subcommands_in_bash(self):
        import os
        import subprocess
        env = {key: value for key, value in os.environ.items() if not key.startswith('BASH_FUNC_')}
        env.pop('BASH_ENV', None)
        env.update(TOOL.heavy_functions(['cargo build', 'cargo test']))
        result = subprocess.run(['/bin/bash', '-c', 'homelab-heavy() { echo "queued $*"; }; command() { echo "direct $*"; }; cargo test -q; cargo fmt'],
                                env=env, text=True, capture_output=True)
        self.assertEqual(result.stdout, 'queued cargo test -q\ndirect cargo fmt\n', result.stderr)

    def test_the_tool_is_named_without_its_arguments(self):
        self.assertEqual(TOOL.tool_name(['-lc', '/usr/bin/tsc --noEmit -p secret-project']), 'tsc')
        self.assertEqual(TOOL.tool_name(['script.sh']), 'the tool')


class ReadableReason(unittest.TestCase):
    def test_a_kernel_kill_names_the_cap_and_what_to_do(self):
        message = TOOL.oom_message(137, {'oom_kill': 1}, 4096, 'turbo')
        self.assertTrue(message.startswith('AGENT_TOOL_OOM_KILLED: turbo used more than its memory cap of 4096 MiB'))
        self.assertIn('TURBO_CONCURRENCY', message)

    def test_a_kill_without_events_is_reported_without_claiming_a_cause(self):
        message = TOOL.oom_message(-9, {}, 4096, 'tsc')
        self.assertTrue(message.startswith('AGENT_TOOL_KILLED: tsc ended with SIGKILL'))

    def test_other_exits_say_nothing(self):
        self.assertIsNone(TOOL.oom_message(1, {'oom_kill': 1}, 4096, 'tsc'))
        self.assertIsNone(TOOL.oom_message(0, {}, 4096, 'tsc'))

    def test_events_are_read_from_the_scope(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'memory.events'
            path.write_text('low 0\nhigh 12\nmax 3\noom 1\noom_kill 1\n')
            self.assertEqual(TOOL.read_events(path)['oom_kill'], 1)
            self.assertEqual(TOOL.read_events(Path(directory) / 'missing'), {})
