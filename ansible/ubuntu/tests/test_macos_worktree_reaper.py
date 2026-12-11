"""macOS orphan selection and signal safety, mocked on every platform."""
import ctypes
import os
from pathlib import Path
import signal
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch

import test_worktree_reaper as fixture

REAPER = fixture.REAPER


class MacReaper(unittest.TestCase):
    thread = fixture.Reaper.thread
    argv = fixture.Reaper.argv

    def setUp(self):
        fixture.Reaper.setUp(self)
        self.process = REAPER.MacProcess(123, os.getuid(), os.getuid(), 1, 0xffffffff,
                                        (1000, 123456), Path('/usr/bin/node'),
                                        self.tree, (b'node', b'server.js'))
        self.inspector = Mock()
        self.inspector.pids.return_value = [123, 123]
        self.inspector.bsd.return_value = self.process[:6]
        self.inspector.inspect.return_value = self.process

    def run_mac(self, after_term=None):
        report = {'term': [], 'kill': [], 'worktrees': set()}
        with patch.object(REAPER.os, 'kill') as kill, \
             patch.object(REAPER.time, 'sleep', side_effect=after_term):
            REAPER.reap_macos(self.evidence, self.inspector, self.root, 5, report)
        return report, kill.call_args_list

    def test_orphan_receives_term_then_kill_with_two_fresh_checks(self):
        report, calls = self.run_mac()
        self.assertEqual([tuple(c.args) for c in calls], [(123, signal.SIGTERM), (123, signal.SIGKILL)])
        self.assertEqual(self.inspector.inspect.call_count, 3)
        self.assertEqual(report, {'term': [123], 'kill': [123], 'worktrees': {'t3-fixture'}})

    def test_own_user_parent_and_controlling_terminal_are_required(self):
        for changes in [{'uid': os.getuid() + 1}, {'ruid': os.getuid() + 1},
                        {'ppid': 456}, {'tdev': 0}, {'tdev': 123}]:
            with self.subTest(changes=changes):
                self.inspector.inspect.return_value = self.process._replace(**changes)
                self.assertEqual(self.run_mac()[1], [])

    def test_birth_at_or_after_settlement_is_spared(self):
        closed = self.evidence.eligible()[self.tree]
        for birth in [(closed, 0), (closed, 1), (closed + 1, 0)]:
            self.inspector.inspect.return_value = self.process._replace(started=birth)
            self.assertEqual(self.run_mac()[1], [])

    def test_recycled_or_changed_process_is_spared_before_either_signal(self):
        for change in [{'started': (1000, 123457)}, {'ppid': 2}, {'tdev': 42},
                       {'uid': os.getuid() + 1}, {'args': (b'codex',)},
                       {'exe': Path('/usr/bin/claude')}, {'cwd': Path('/tmp')}]:
            for phase in ['term', 'kill']:
                with self.subTest(change=change, phase=phase):
                    changed = self.process._replace(**change)
                    self.inspector.inspect.side_effect = ([self.process, changed] if phase == 'term'
                                                         else [self.process, self.process, changed])
                    report, calls = self.run_mac()
                    self.assertEqual(len(calls), 0 if phase == 'term' else 1)
                    self.assertEqual(report['kill'], [])

    def test_resumed_thread_during_process_inspection_prevents_term(self):
        def inspect(_):
            if self.inspector.inspect.call_count == 2:
                self.thread('shared', status=None)
            return self.process
        self.inspector.inspect.side_effect = inspect
        self.assertEqual(self.run_mac()[1], [])

    def test_birth_changed_after_full_inspection_prevents_signal(self):
        self.inspector.bsd.return_value = self.process._replace(started=(1000, 999999))[:6]
        self.assertEqual(self.run_mac()[1], [])

    def test_unreadable_identity_fails_closed_before_either_signal(self):
        for error in [PermissionError(), ProcessLookupError(), ValueError('truncated'),
                      subprocess.TimeoutExpired('lsof', 5)]:
            for phase in ['term', 'kill']:
                with self.subTest(error=error, phase=phase):
                    self.inspector.inspect.side_effect = ([self.process, error] if phase == 'term'
                                                         else [self.process, self.process, error])
                    self.assertEqual(len(self.run_mac()[1]), 0 if phase == 'term' else 1)

    def test_resumed_thread_prevents_escalation(self):
        report, calls = self.run_mac(lambda _: self.thread('shared', status=None))
        self.assertEqual(len(calls), 1)
        self.assertEqual(report['kill'], [])

    def test_unknown_thread_and_shared_active_thread_are_spared(self):
        self.thread('shared', status=None)
        self.assertEqual(self.run_mac()[1], [])
        self.writer.execute('DELETE FROM orchestration_v2_projection_threads')
        self.assertEqual(self.run_mac()[1], [])

    def test_all_provider_names_paths_and_ambiguous_worktrees_are_spared(self):
        variants = [(name.encode(),) for name in ['codex', 'claude', 'opencode', 'gemini',
                                                 'copilot', 't3code', 't3.js', 'app-server']]
        variants += [(b'node', ('/opt/node_modules/' + package + '/index.js').encode())
                     for package in ['@openai/codex', '@anthropic-ai/claude-code',
                                     '@google/gemini-cli', '@github/copilot', 'opencode-ai', '@t3tools/tool']]
        variants += [(b'node', b'server.js', os.fsencode('--path=' + str(self.root / 'sample/t3-active')))]
        for argv in variants:
            with self.subTest(argv=argv):
                self.inspector.inspect.return_value = self.process._replace(args=argv)
                self.assertEqual(self.run_mac()[1], [])


class MacInspection(unittest.TestCase):
    def test_procargs_preserves_argument_boundaries_and_excludes_environment(self):
        raw = (int(4).to_bytes(4, sys.byteorder) + b'/usr/bin/node\0\0\0node\0'
               b'/tmp/a b\nfile.js\0\0--flag\0TOKEN=never-read\0')
        self.assertEqual(REAPER.mac_argv(raw), (b'node', b'/tmp/a b\nfile.js', b'', b'--flag'))
        for bad in [b'', b'\0' * 4, raw[:20], raw[:4] + b'no terminator']:
            with self.assertRaises(ValueError):
                REAPER.mac_argv(bad)

    def test_cwd_requires_exact_nul_delimited_pid_and_descriptor(self):
        good = b'p123\0\nfcwd\0n/tmp/a b\nfile\0\n'
        with patch.object(REAPER.subprocess, 'run', return_value=Mock(stdout=good)) as run:
            self.assertEqual(REAPER.mac_cwd(123), Path('/tmp/a b\nfile'))
            self.assertIn('-a', run.call_args.args[0])
        for bad in [good.replace(b'p123', b'p124'), good.replace(b'fcwd', b'ftxt'),
                    good + good, good.replace(b'n/tmp', b'nrelative'), b'']:
            with patch.object(REAPER.subprocess, 'run', return_value=Mock(stdout=bad)):
                with self.assertRaises(ValueError):
                    REAPER.mac_cwd(123)

    def test_native_identity_rejects_short_reads_and_invalid_birth(self):
        inspector = REAPER.MacInspector.__new__(REAPER.MacInspector)
        inspector.lib = Mock()
        inspector.lib.proc_pidinfo.return_value = 0
        with self.assertRaises(OSError):
            inspector.bsd(123)
        inspector.lib.proc_pidinfo.return_value = ctypes.sizeof(REAPER.BsdInfo)
        with self.assertRaises(ValueError):
            inspector.bsd(123)

    def test_cli_requires_agent_tree_only_without_macos(self):
        command = [sys.executable, str(fixture.SPEC.origin), '--home', '/nonexistent/reaper-fixture',
                   '--grace-minutes', '30', '--term-seconds', '5']
        linux = subprocess.run(command, capture_output=True, text=True, check=False)
        self.assertIn('--agent-tree is required', linux.stderr)
        mac = subprocess.run(command + ['--macos'], capture_output=True, text=True, check=False)
        self.assertEqual(mac.stderr, '')
        self.assertIn('"unknown": true', mac.stdout)

    def test_bsd_identity_abi(self):
        self.assertEqual(ctypes.sizeof(REAPER.BsdInfo), 136)
        self.assertEqual(REAPER.BsdInfo.start_sec.offset, 120)

    @unittest.skipUnless(sys.platform == 'darwin', 'requires macOS native process APIs')
    def test_native_inspection_of_test_process_without_signalling(self):
        inspector = REAPER.MacInspector()
        pid = os.getpid()
        self.assertIn(pid, inspector.pids())
        identity = inspector.bsd(pid)
        self.assertEqual(identity[:4], (pid, os.getuid(), os.getuid(), os.getppid()))
        self.assertEqual(REAPER.mac_cwd(pid).resolve(), Path.cwd().resolve())
        # Permit this attached test process through the orphan prefilter only;
        # executable, cwd, argv, birth and native bsd reads remain real.
        def orphan_identity(target):
            native = original(target)
            return (*native[:3], 1, 0xffffffff, native[5])
        original = inspector.bsd
        with patch.object(inspector, 'bsd', side_effect=orphan_identity):
            process = inspector.inspect(pid)
        self.assertEqual(process.started, identity[5])
        self.assertTrue(process.exe.is_absolute())
        self.assertTrue(process.args)
