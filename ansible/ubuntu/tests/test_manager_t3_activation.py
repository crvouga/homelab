"""The manager activation job never stops T3 on an activity guess."""
import importlib.util
import json
import os
import plistlib
from pathlib import Path
import shutil
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('manager_activation', ROOT / 'macos/t3-activate.py')
activation = importlib.util.module_from_spec(spec)
spec.loader.exec_module(activation)


class ManagerActivation(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.home = Path(self.temporary.name)
        self.directory = self.home / 'activation'
        self.directory.mkdir()
        shutil.copy(ROOT / 'ubuntu/t3-idle.py', self.directory / 't3-idle.py')
        self.desired = {'path': '/verified/T3.app', 'bundleId': 'com.t3tools.t3code',
                        'version': '0.1.0', 'convergePid': 0}
        self.write_desired()
        userdata = self.home / '.t3/userdata'
        userdata.mkdir(parents=True)
        self.database = userdata / 'statev2.sqlite'
        self.connection = sqlite3.connect(self.database)
        self.addCleanup(self.connection.close)
        self.connection.execute('create table orchestration_v2_projection_runs(status text)')
        (userdata / 'server-runtime.json').write_text(json.dumps({'pid': os.getpid(), 'serverVersion': '0.1.0'}))
        self.calls = []

    def write_desired(self):
        (self.directory / 'desired.json').write_text(json.dumps(self.desired))

    def execute(self, args, **_kwargs):
        self.calls.append(args)

    def test_converge_finishes_first(self):
        self.desired['convergePid'] = os.getpid()
        self.write_desired()
        self.assertEqual(activation.activate(self.directory, self.home, self.execute), 'converging')
        self.assertEqual(self.calls, [])

    def test_every_unfinished_turn_blocks_activation(self):
        for status in ['queued', 'preparing', 'starting', 'running', 'waiting']:
            with self.subTest(status=status):
                self.connection.execute('delete from orchestration_v2_projection_runs')
                self.connection.execute('insert into orchestration_v2_projection_runs values (?)', (status,))
                self.connection.commit()
                self.assertEqual(activation.activate(self.directory, self.home, self.execute), 'busy')
                self.assertEqual(self.calls, [])

    def test_unreadable_activity_blocks_activation(self):
        self.connection.execute('drop table orchestration_v2_projection_runs')
        self.connection.commit()
        self.assertEqual(activation.activate(self.directory, self.home, self.execute), 'activity-unknown')
        self.assertEqual(self.calls, [])

    def test_idle_activation_verifies_signature_then_running_release(self):
        self.assertEqual(activation.activate(self.directory, self.home, self.execute), 'ready')
        self.assertEqual([args[0] for args in self.calls], ['/usr/bin/codesign', '/usr/bin/osascript'])
        self.assertIn(self.desired['version'], self.calls[0][3])
        self.assertEqual(self.calls[1][-3:], ['com.t3tools.t3code', '/verified/T3.app', '0.1.0'])

    def test_old_server_is_not_reported_ready(self):
        self.desired['version'] = '0.1.1'
        self.write_desired()
        self.assertEqual(activation.activate(self.directory, self.home, self.execute), 'server-starting')

    def test_invalid_signature_prevents_activation(self):
        with patch.object(activation.subprocess, 'run', side_effect=RuntimeError('invalid')) as run:
            with self.assertRaises(RuntimeError):
                activation.activate(self.directory, self.home, run)
            self.assertEqual(run.call_count, 1)

    def test_known_login_launcher_follows_the_verified_bundle(self):
        old = self.home / 'old.app/Contents'
        old.mkdir(parents=True)
        (old / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier': 'com.t3tools.t3code'}))
        launcher = self.home / 'Library/LaunchAgents/local.autostart.t3code.plist'
        launcher.parent.mkdir(parents=True)
        launcher.write_bytes(plistlib.dumps({'Label': 'local.autostart.t3code', 'ProgramArguments':
            ['/usr/bin/open', '-g', '-W', '-a', str(old.parent)]}))
        self.assertEqual(activation.activate(self.directory, self.home, self.execute), 'ready')
        self.assertEqual(plistlib.loads(launcher.read_bytes())['ProgramArguments'][-1], '/verified/T3.app')
        self.assertTrue(launcher.with_suffix('.plist.before-homelab').exists())
        self.assertEqual([args[0] for args in self.calls],
                         ['/usr/bin/codesign', '/bin/launchctl', '/usr/bin/osascript', '/bin/launchctl'])

    def test_unrelated_login_launcher_is_preserved(self):
        launcher = self.home / 'Library/LaunchAgents/local.autostart.t3code.plist'
        launcher.parent.mkdir(parents=True)
        original = plistlib.dumps({'Label': 'local.autostart.t3code', 'ProgramArguments': ['/foreign/app']})
        launcher.write_bytes(original)
        activation.activate(self.directory, self.home, self.execute)
        self.assertEqual(launcher.read_bytes(), original)
        self.assertEqual([args[0] for args in self.calls], ['/usr/bin/codesign', '/usr/bin/osascript'])
