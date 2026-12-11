"""Launchd retries the declared desktop after converge and T3 turns finish."""
import fcntl
import importlib.util
import json
import os
import plistlib
import shutil
from pathlib import Path
import subprocess
from datetime import datetime, timezone


def alive(pid):
    if not isinstance(pid, int) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False


def migrate_startup(home, desired, run):
    """Retarget only the known open-at-login launcher for this signed bundle."""
    launcher = home / 'Library/LaunchAgents/local.autostart.t3code.plist'
    if not launcher.exists():
        return None
    config = plistlib.loads(launcher.read_bytes())
    args = config.get('ProgramArguments', [])
    if (config.get('Label') != 'local.autostart.t3code' or len(args) != 5
            or args[:4] != ['/usr/bin/open', '-g', '-W', '-a']
            or args[-1] == desired['path']):
        return None
    info = Path(args[-1]) / 'Contents/Info.plist'
    if not info.is_file() or plistlib.loads(info.read_bytes()).get('CFBundleIdentifier') != desired['bundleId']:
        return None
    backup = launcher.with_suffix('.plist.before-homelab')
    if not backup.exists():
        shutil.copy2(launcher, backup)
    service = f'gui/{os.getuid()}/local.autostart.t3code'
    loaded = run(['/bin/launchctl', 'print', service],
                 check=False, capture_output=True, timeout=15).returncode == 0
    if loaded:
        run(['/bin/launchctl', 'bootout', service],
            check=True, capture_output=True, timeout=15)
    args[-1] = desired['path']
    temporary = launcher.with_suffix('.tmp')
    temporary.write_bytes(plistlib.dumps(config))
    temporary.replace(launcher)
    # A disabled or unloaded login launcher stays that way.
    return launcher if loaded else None


def activate(directory, home, run=subprocess.run):
    desired = json.loads((directory / 'desired.json').read_text())
    if alive(desired.get('convergePid')):
        return 'converging'
    spec = importlib.util.spec_from_file_location('t3_idle', directory / 't3-idle.py')
    idle = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(idle)
    # Unknown activity is never permission to stop a desktop.
    try:
        if idle.running_turns(home / '.t3/userdata/statev2.sqlite'):
            return 'busy'
    except Exception:
        return 'activity-unknown'
    requirement = ('anchor apple generic and identifier "com.t3tools.t3code" '
                   'and certificate leaf[subject.OU] = "ARK85ZXQ4Z" '
                   'and info[CFBundleShortVersionString] = "' + desired['version'] + '"')
    run(['/usr/bin/codesign', '--verify', '--strict', '-R=' + requirement,
         desired['path']], check=True, capture_output=True, timeout=90)
    launcher = migrate_startup(home, desired, run)
    try:
        run(['/usr/bin/osascript', '-l', 'JavaScript', str(directory / 'activate.js'),
             desired['bundleId'], desired['path'], desired['version']],
            check=True, capture_output=True, timeout=90)
    finally:
        if launcher:
            run(['/bin/launchctl', 'bootstrap', f'gui/{os.getuid()}', str(launcher)],
                check=True, capture_output=True, timeout=15)
    runtime = json.loads((home / '.t3/userdata/server-runtime.json').read_text())
    if runtime.get('serverVersion') != desired['version'] or not alive(runtime.get('pid')):
        return 'server-starting'
    return 'ready'


def failure_details(error):
    details = {'status': 'failed', 'error': type(error).__name__}
    if isinstance(error, (subprocess.CalledProcessError, subprocess.TimeoutExpired)):
        details['operation'] = Path(error.cmd[0]).name
        if isinstance(error, subprocess.CalledProcessError):
            details['exitCode'] = error.returncode
    return details


def main():
    directory = Path(__file__).resolve().parent
    with (directory / 'activation.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        try:
            report = {'status': activate(directory, Path.home())}
        except Exception as error:
            report = failure_details(error)
            failure = directory / 'last-failure.json'
            failure.write_text(json.dumps({**report, 'at': datetime.now(timezone.utc).isoformat()}) + '\n')
        result = directory / 'result.json'
        temporary = result.with_suffix('.tmp')
        temporary.write_text(json.dumps(report) + '\n')
        temporary.replace(result)


if __name__ == '__main__':
    main()
