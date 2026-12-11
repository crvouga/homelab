"""A worktree is eligible only while all its T3 threads provide old terminal evidence."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('reaper', Path(__file__).parents[1] / 'worktree-reaper.py')
REAPER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(REAPER)
OLD = '2025-03-04T00:00:00.000Z'


class Reaper(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name)
        self.root = base / '.t3/worktrees'
        self.tree = self.root / 'sample/t3-fixture'
        self.proc = base / 'proc'
        self.group = '/user.slice/app-t3code-agents.slice/t3code-codex-fixture.scope'
        state = base / 'statev2.sqlite'
        self.writer = sqlite3.connect(state, isolation_level=None)
        self.addCleanup(self.writer.close)
        reader = sqlite3.connect(state.as_uri() + '?mode=ro', uri=True)
        self.addCleanup(reader.close)
        self.writer.executescript("""
            CREATE TABLE projection_projects(project_id TEXT PRIMARY KEY, workspace_root TEXT);
            CREATE TABLE orchestration_v2_projection_threads(
              thread_id TEXT PRIMARY KEY, project_id TEXT, updated_at TEXT, deleted_at TEXT, payload_json TEXT);
            CREATE TABLE orchestration_v2_projection_runs(
              thread_id TEXT, status TEXT NOT NULL, completed_at TEXT, requested_at TEXT);
        """)
        self.evidence = REAPER.Evidence(reader, self.root, 30, state, state.stat())
        self.thread('old')
        self.pid = self.proc / '123'
        self.pid.mkdir(parents=True)
        (self.proc / 'stat').write_text('btime 1000\n')
        (self.pid / 'stat').write_text('123 (process (name)) ' + ' '.join(['0'] * 20))
        (self.pid / 'cgroup').write_text('0::' + self.group + '\n')
        (self.pid / 'exe').symlink_to('/usr/bin/node')
        (self.pid / 'cwd').symlink_to(self.tree / 'apps/api')
        self.argv('node', 'server.js')

    def thread(self, name, status='settled', updated=OLD, deleted=None, path=True):
        payload = {'worktreePath': str(self.tree) if path else None,
                   'settledOverride': status, 'settledAt': OLD, 'unsettledAt': None}
        self.writer.execute('INSERT OR REPLACE INTO orchestration_v2_projection_threads VALUES(?,?,?,?,?)',
                            (name, 'project', updated, deleted, json.dumps(payload)))

    def argv(self, *args):
        (self.pid / 'cmdline').write_bytes(b'\0'.join(os.fsencode(arg) for arg in args) + b'\0')

    def test_requires_known_old_settlement_or_tombstone_for_every_owner(self):
        self.assertEqual(set(self.evidence.eligible()), {self.tree})
        self.thread('shared', status=None)
        self.assertEqual(set(self.evidence.eligible()), set())
        self.thread('shared', status=None, deleted=OLD)
        self.assertEqual(set(self.evidence.eligible()), {self.tree})
        self.thread('shared', updated='2999-01-01')
        self.assertEqual(set(self.evidence.eligible()), set())
        self.thread('shared', updated='invalid')
        self.assertEqual(set(self.evidence.eligible()), set())
        self.writer.execute('DELETE FROM orchestration_v2_projection_threads')
        self.assertEqual(set(self.evidence.eligible()), set())

    def test_database_replacement_invalidates_the_cached_snapshot(self):
        self.assertIn(self.tree, self.evidence.eligible())
        state = self.evidence.state
        state.rename(state.with_suffix('.old'))
        state.touch()
        with self.assertRaises(ValueError):
            self.evidence.eligible()

    def test_project_root_thread_protects_the_same_worktree(self):
        self.writer.execute('INSERT INTO projection_projects VALUES(?,?)', ('project', str(self.tree)))
        self.thread('project-root', status=None, path=False)
        self.assertEqual(set(self.evidence.eligible()), set())

    def test_unfinished_recent_and_unknown_runs_protect_settled_thread(self):
        for status, completed in [('waiting', None), ('new-state', OLD), ('completed', 'bad'),
                                  ('completed', '2999-01-01')]:
            with self.subTest(status=status, completed=completed):
                self.writer.execute('INSERT INTO orchestration_v2_projection_runs VALUES(?,?,?,?)',
                                    ('old', status, completed, OLD))
                self.assertEqual(set(self.evidence.eligible()), set())
                self.writer.execute('DELETE FROM orchestration_v2_projection_runs')

    def test_scan_includes_detached_agent_tools_and_spares_interactive_scopes(self):
        cgroups = self.proc.parent / 'cgroups'
        agent_tree = cgroups / 'agents.slice'
        for pid, unit in enumerate(['thread.slice/t3code-codex-a.scope', 'homelab-tool-b.scope',
                                    'run-c.service', 'run-d.scope', 't3code-terminal-e.scope',
                                    't3code-preview-browser-f.scope'], 101):
            (agent_tree / unit).mkdir(parents=True)
            (agent_tree / unit / 'cgroup.procs').write_text(str(pid))
        self.assertEqual({pid for pid, _ in REAPER.scope_processes(agent_tree, cgroups)},
                         {101, 102, 103, 104})

    def owner(self):
        return REAPER.attribution(self.pid, self.group, self.root)

    def test_only_attributed_processes_inside_the_scope_are_candidates(self):
        self.assertEqual(self.owner(), self.tree)
        self.argv('node', self.root / 'sample/t3-running/index.js')
        self.assertIsNone(self.owner())
        self.argv('node', '/opt/t3/dist/codex.js', 'app-server')
        self.assertIsNone(self.owner())
        self.argv('t3', 'serve')
        self.assertIsNone(self.owner())
        self.argv('node', 'index.js')
        (self.pid / 'cgroup').write_text('0::/elsewhere\n')
        self.assertIsNone(self.owner())

    def test_script_entrypoint_identifies_chdir_but_an_incidental_reference_does_not(self):
        (self.pid / 'cwd').unlink()
        (self.pid / 'cwd').symlink_to('/tmp')
        self.argv('node', self.tree / 'index.js')
        self.assertEqual(self.owner(), self.tree)
        self.argv('node', '/app/check.js', self.tree / 'index.js')
        self.assertIsNone(self.owner())

    def signals(self, after_term, send):
        report = {'term': [], 'kill': [], 'worktrees': set()}
        with patch.object(REAPER.os, 'pidfd_open', create=True, return_value=456) as acquire, \
             patch.object(REAPER.os, 'close') as close, \
             patch.object(REAPER.signal, 'pidfd_send_signal', create=True, side_effect=send), \
             patch.object(REAPER.time, 'sleep', side_effect=after_term):
            REAPER.reap(self.evidence, [(123, self.group)], self.proc, self.root, 5, report)
            acquire.assert_called_once_with(123)
            close.assert_called_once_with(456)
        return report

    def test_process_born_after_settlement_is_spared(self):
        (self.proc / 'stat').write_text('btime 4000000000\n')
        self.assertEqual(self.signals(lambda _: None, lambda *_: self.fail('unexpected signal'))['term'], [])

    def test_resumed_work_during_grace_is_spared(self):
        sent = []
        report = self.signals(lambda _: self.thread('shared', status=None), lambda *args: sent.append(args))
        self.assertEqual(sent, [(456, signal.SIGTERM)])
        self.assertEqual(report['kill'], [])

    def test_pid_reuse_after_term_cannot_signal_the_new_process(self):
        def send(fd, sig):
            self.assertEqual(fd, 456)
            if sig == signal.SIGKILL:
                # pidfd_send_signal reports ESRCH after the original exits.
                raise ProcessLookupError()
        report = self.signals(lambda _: None, send)
        self.assertEqual(report, {'term': [123], 'kill': [], 'worktrees': {'t3-fixture'}})

    @unittest.skipUnless(hasattr(os, 'pidfd_open') and hasattr(signal, 'pidfd_send_signal'),
                         'requires Linux pidfds')
    def test_real_process_in_settled_worktree_exits_on_term(self):
        self.tree.mkdir(parents=True)
        # Wait for exec and interpreter startup before inspecting /proc; a
        # transiently empty cmdline during startup must remain fail-closed.
        with subprocess.Popen([sys.executable, '-c',
                               'import time; print("ready", flush=True); time.sleep(30)'],
                              cwd=self.tree, stdout=subprocess.PIPE) as child:
            try:
                self.assertEqual(child.stdout.readline(), b'ready\n')
                process = Path('/proc') / str(child.pid)
                group = (process / 'cgroup').read_text().strip()
                if not group.startswith('0::') or '\n' in group:
                    self.skipTest('requires unified cgroups')
                # Use the fixture boot time to put this child before the old
                # settlement date while reading its real executable, cwd and PID.
                (self.proc / str(child.pid)).symlink_to(process)
                report = {'term': [], 'kill': [], 'worktrees': set()}
                REAPER.reap(self.evidence, [(child.pid, group[3:])], self.proc,
                            self.root, 0.05, report)
                self.assertEqual(child.wait(timeout=2), -signal.SIGTERM)
                self.assertEqual(report['term'], [child.pid])
                self.assertEqual(report['kill'], [])
            finally:
                child.kill()

    def test_straggler_receives_both_signals_on_the_original_handle(self):
        sent = []
        report = self.signals(lambda _: None, lambda *args: sent.append(args))
        self.assertEqual(sent, [(456, signal.SIGTERM), (456, signal.SIGKILL)])
        self.assertEqual(report['kill'], [123])
