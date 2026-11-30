"""Fixture gates are tested without Docker, SSH, or a real machine."""
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest

from vm_fixture import FixtureSetupError, memory_fixture_ready, validate_fixture_paths


class FixturePaths(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.workspace = self.root / 'source'
        self.artifacts = self.root / 'artifacts'
        self.verification = self.root / 'verification'
        self.artifacts.mkdir()
        for name in ('ansible/ubuntu/baseline.yml', 'ansible/ubuntu/policy.json',
                     'ansible/ubuntu/tests/fixture.yml', 'mise.toml'):
            path = self.workspace / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text('fixture')
        self.verification.mkdir()
        (self.verification / 'verify').write_text('observer')

    def validate(self, mode='baseline', bootstrap=None):
        validate_fixture_paths(self.workspace, self.artifacts, self.verification, mode, bootstrap)

    def test_complete_fresh_fixture_is_accepted(self):
        self.validate()

    def test_partially_modified_guest_is_refused_before_boot(self):
        (self.artifacts / 'guest.qcow2').write_bytes(b'old guest')
        with self.assertRaisesRegex(FixtureSetupError, 'partially modified guest cannot be reused'):
            self.validate()

    def test_missing_observer_is_a_setup_failure(self):
        (self.verification / 'verify').unlink()
        with self.assertRaisesRegex(FixtureSetupError, 'Missing VM setup files:'):
            self.validate()

    def test_missing_playbook_is_a_setup_failure(self):
        (self.workspace / 'ansible/ubuntu/baseline.yml').unlink()
        with self.assertRaisesRegex(FixtureSetupError, 'Missing VM setup files:'):
            self.validate()

    def test_bootstrap_is_not_inferred_from_a_missing_mount(self):
        (self.verification / 'bootstrap').write_text('observer')
        with self.assertRaisesRegex(FixtureSetupError, 'bootstrap source must be mounted explicitly'):
            self.validate('bootstrap')

    def test_bootstrap_requires_all_source_inputs(self):
        (self.verification / 'bootstrap').write_text('observer')
        source = self.root / 'bootstrap'
        source.mkdir()
        (source / 'revision').write_text('revision')
        with self.assertRaisesRegex(FixtureSetupError, 'source.bundle'):
            self.validate('bootstrap', source)


class MemoryReadiness(unittest.TestCase):
    def probe(self, fail_at=None, audit=''):
        calls = []
        def run(command):
            calls.append(command)
            if len(calls) == fail_at:
                raise RuntimeError('untrusted raw command output')
            return SimpleNamespace(stdout=audit if command[-1] == 'sudo dpkg --audit' else '')
        return calls, run

    def test_each_required_fixture_gate_precedes_memory_verification(self):
        calls, run = self.probe()
        ready = memory_fixture_ready(['ssh', 'fixture'], run, 'fixture.service', 'local API probe')
        self.assertEqual(ready, [
            'fixture files', 'disposable marker', 'package timers', 'compressed swap',
            'memory controller', 'user-service pressure policy', 'T3 service', 'T3 local API', 'package manager idle and clean',
        ])
        self.assertEqual(len(calls), 10)

    def test_unready_files_swap_and_service_are_setup_failures(self):
        for index, label in ((1, 'fixture files'), (4, 'compressed swap'),
                             (6, 'user-service pressure policy'), (7, 'T3 service'), (8, 'T3 local API')):
            with self.subTest(label=label):
                calls, run = self.probe(index)
                with self.assertRaisesRegex(FixtureSetupError, 'fixture not ready: ' + label):
                    memory_fixture_ready(['ssh', 'fixture'], run, 'fixture.service', 'local API probe')
                self.assertEqual(len(calls), index)

    def test_package_contention_blocks_memory_verification(self):
        _, run = self.probe(9)
        with self.assertRaisesRegex(FixtureSetupError, 'package manager is not idle and clean'):
            memory_fixture_ready(['ssh', 'fixture'], run, 'fixture.service', 'local API probe')

    def test_an_interrupted_package_database_blocks_memory_verification(self):
        _, run = self.probe(audit='unfinished packages')
        with self.assertRaisesRegex(FixtureSetupError, 'package manager is not idle and clean'):
            memory_fixture_ready(['ssh', 'fixture'], run, 'fixture.service', 'local API probe')


if __name__ == '__main__':
    unittest.main()
