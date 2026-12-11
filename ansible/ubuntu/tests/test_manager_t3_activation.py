"""The manager activation job never stops T3 on an activity guess."""
import importlib.util
import json
import os
import plistlib
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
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
        return subprocess.CompletedProcess(args, 0)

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
                         ['/usr/bin/codesign', '/bin/launchctl', '/bin/launchctl', '/usr/bin/osascript', '/bin/launchctl'])

    def test_disabled_login_launcher_is_updated_without_loading_it(self):
        old = self.home / 'old.app/Contents'
        old.mkdir(parents=True)
        (old / 'Info.plist').write_bytes(plistlib.dumps({'CFBundleIdentifier': 'com.t3tools.t3code'}))
        launcher = self.home / 'Library/LaunchAgents/local.autostart.t3code.plist'
        launcher.parent.mkdir(parents=True)
        launcher.write_bytes(plistlib.dumps({'Label': 'local.autostart.t3code', 'ProgramArguments':
            ['/usr/bin/open', '-g', '-W', '-a', str(old.parent)]}))

        def execute(args, **kwargs):
            self.calls.append(args)
            return subprocess.CompletedProcess(args, 113 if args[1] == 'print' else 0)

        self.assertEqual(activation.activate(self.directory, self.home, execute), 'ready')
        self.assertEqual(plistlib.loads(launcher.read_bytes())['ProgramArguments'][-1], '/verified/T3.app')
        self.assertEqual([args[1] for args in self.calls], ['--verify', 'print', '-l'])

    def test_failure_diagnostics_exclude_arguments_and_subprocess_output(self):
        error = subprocess.CalledProcessError(1, ['/usr/bin/osascript', 'private-path'],
                                            output='private-output', stderr='private-error')
        self.assertEqual(activation.failure_details(error),
                         {'status': 'failed', 'error': 'CalledProcessError', 'operation': 'osascript', 'exitCode': 1})

    @unittest.skipUnless(sys.platform == 'darwin' and shutil.which('swiftc'), 'requires macOS AppKit and Swift')
    def test_running_desktop_switches_to_another_bundle(self):
        # A real AppKit process catches stale NSRunningApplication state that
        # subprocess mocks cannot: JXA must service its main run loop.
        source = self.home / 'fixture.swift'
        source.write_text('import AppKit\nlet app = NSApplication.shared\n'
                          'app.setActivationPolicy(.prohibited)\napp.run()\n')
        binary = self.home / 'fixture'
        subprocess.run(['swiftc', str(source), '-o', str(binary)], check=True, capture_output=True, timeout=60)
        bundle_id = f'dev.homelab.activation-test-{os.getpid()}'
        inspect = ("ObjC.import('AppKit'); const apps = "
                   f"$.NSRunningApplication.runningApplicationsWithBundleIdentifier('{bundle_id}');")
        self.addCleanup(subprocess.run, ['/usr/bin/osascript', '-l', 'JavaScript', '-e',
            inspect + 'for(let i=0;i<Number(apps.count);i++) apps.objectAtIndex(i).forceTerminate;'],
            capture_output=True, timeout=15)
        apps = []
        for version in ['1.0', '2.0']:
            app = self.home / f'{version}.app'
            executable = app / 'Contents/MacOS/fixture'
            executable.parent.mkdir(parents=True)
            shutil.copy2(binary, executable)
            (app / 'Contents/Info.plist').write_bytes(plistlib.dumps({
                'CFBundleIdentifier': bundle_id, 'CFBundleExecutable': 'fixture',
                'CFBundlePackageType': 'APPL', 'CFBundleShortVersionString': version, 'LSUIElement': True}))
            apps.append(app)
        play = (ROOT / 'macos/t3-activate.yml').read_text()
        script = self.home / 'activate.js'
        script.write_text(textwrap.dedent(play.split('    t3_activation_script: |\n')[1]
                                         .split('    t3_activation_directory:')[0]))
        # First activation verifies that the old fixture has actually started.
        for app, version in zip(apps, ['1.0', '2.0']):
            subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', str(script), bundle_id, str(app), version],
                           check=True, capture_output=True, timeout=30)
        live = subprocess.run(['/usr/bin/osascript', '-l', 'JavaScript', '-e',
            inspect + 'if(Number(apps.count)!==1) throw Error("expected one app"); '
            'ObjC.unwrap(apps.objectAtIndex(0).bundleURL.path);'],
            check=True, capture_output=True, text=True, timeout=15)
        self.assertEqual(Path(live.stdout.strip()).resolve(), apps[1].resolve())

    def test_unrelated_login_launcher_is_preserved(self):
        launcher = self.home / 'Library/LaunchAgents/local.autostart.t3code.plist'
        launcher.parent.mkdir(parents=True)
        original = plistlib.dumps({'Label': 'local.autostart.t3code', 'ProgramArguments': ['/foreign/app']})
        launcher.write_bytes(original)
        activation.activate(self.directory, self.home, self.execute)
        self.assertEqual(launcher.read_bytes(), original)
        self.assertEqual([args[0] for args in self.calls], ['/usr/bin/codesign', '/usr/bin/osascript'])
