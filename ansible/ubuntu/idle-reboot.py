#!/usr/bin/python3
"""Reboot the worker to finish updates, but only while it is idle.

Managed by homelab converge: ansible/ubuntu/tasks/updates.yml installs it as
personal-fleet-idle-reboot.service, started by personal-fleet-idle-reboot.timer.
Updates install themselves (unattended-upgrades) and kernel and library
updates apply after a reboot. A worker is cattle: nobody should have to reboot
it. A reboot ends every running agent turn, so this reboots only when all of
these hold, and otherwise leaves the worker as it is until the next run:

  * Ubuntu says a reboot is required (/var/run/reboot-required);
  * the worker has been up for --min-uptime-minutes, so a worker that keeps
    asking for a reboot is never rebooted in a loop;
  * no apt or dpkg process holds the package lock, so an upgrade is not cut off;
  * T3 runs no agent turn and none ended in the last --idle-minutes
    (ansible/ubuntu/t3-idle.py). A worker that cannot tell counts as busy.

A worker that never ran T3 has no turn to end.

Usage: idle-reboot.py --t3-idle PATH --state DB --idle-minutes N
         --min-uptime-minutes N
The remaining options name the files it reads and the command it runs, so a
scenario can use stand-ins (features/machines/worker-updates.feature).
"""
import argparse
import fcntl
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

REBOOT_REQUIRED = '/var/run/reboot-required'
UPTIME = '/proc/uptime'
DPKG_LOCK = '/var/lib/dpkg/lock-frontend'


def say(message):
    print(message, flush=True)


def uptime_minutes(path):
    with open(path) as handle:
        return float(handle.read().split()[0]) / 60


def package_manager_busy(path):
    """True while something holds the dpkg lock, or when it cannot be tried."""
    try:
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT, 0o640)
    except OSError:
        return True
    try:
        fcntl.lockf(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return True
    finally:
        os.close(descriptor)
    return False


def operation_lock_busy(path):
    """True while a converge, pull, or upgrade holds the flock-based operation lock."""
    if not path or not os.path.exists(path):
        return False
    try:
        descriptor = os.open(path, os.O_RDONLY)
    except OSError:
        return True
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return True
    finally:
        os.close(descriptor)
    return False


def unit_active(unit):
    """True while the named systemd unit is active or activating."""
    try:
        result = subprocess.run(
            ['/usr/bin/systemctl', 'is-active', '--quiet', unit],
            capture_output=True,
            timeout=10,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def agent_turns(arguments):
    """None when the worker is idle, otherwise why it is not."""
    if not os.path.exists(arguments.state):
        return None
    base = [sys.executable, '-I', '-B', arguments.t3_idle, '--state', arguments.state]
    try:
        verdict = subprocess.run(base, capture_output=True, timeout=60).returncode
    except (OSError, subprocess.SubprocessError):
        return 'T3 could not be asked whether an agent turn runs'
    if verdict == 1:
        return 'an agent turn is running'
    if verdict != 0:
        return 'T3 could not say whether an agent turn runs'
    try:
        reply = subprocess.run(base + ['--activity'], capture_output=True, timeout=60, text=True)
        last = json.loads(reply.stdout.strip().splitlines()[-1])['lastActivity']
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, IndexError):
        return 'the last agent turn could not be read'
    if last is None:
        return None
    try:
        when = datetime.fromisoformat(str(last).replace('Z', '+00:00'))
    except ValueError:
        return 'the last agent turn has an unreadable time'
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    quiet = (datetime.now(timezone.utc) - when).total_seconds() / 60
    if quiet < arguments.idle_minutes:
        return f'an agent turn was active {int(quiet)} minutes ago'
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--t3-idle', required=True)
    parser.add_argument('--state', required=True)
    parser.add_argument('--idle-minutes', type=float, required=True)
    parser.add_argument('--min-uptime-minutes', type=float, required=True)
    parser.add_argument('--reboot-required', default=REBOOT_REQUIRED)
    parser.add_argument('--uptime', default=UPTIME)
    parser.add_argument('--dpkg-lock', default=DPKG_LOCK)
    parser.add_argument('--operation-lock', default=None)
    parser.add_argument('--busy-unit', action='append', default=[])
    parser.add_argument('--reboot-command', nargs='+', default=['/usr/bin/systemctl', 'reboot'])
    arguments = parser.parse_args()

    if not os.path.exists(arguments.reboot_required):
        say('No reboot is pending.')
        return 0
    up = uptime_minutes(arguments.uptime)
    if up < arguments.min_uptime_minutes:
        say(f'Reboot pending; up {int(up)} minutes, waiting for {int(arguments.min_uptime_minutes)}.')
        return 0
    if package_manager_busy(arguments.dpkg_lock):
        say('Reboot pending; the package manager is busy.')
        return 0
    if operation_lock_busy(arguments.operation_lock):
        say('Reboot pending; a fleet operation is running.')
        return 0
    for unit in arguments.busy_unit:
        if unit_active(unit):
            say(f'Reboot pending; waiting for {unit}.')
            return 0
    reason = agent_turns(arguments)
    if reason:
        say(f'Reboot pending; waiting: {reason}.')
        return 0
    say('Reboot pending and the worker is idle: rebooting.')
    return subprocess.run(arguments.reboot_command).returncode


if __name__ == '__main__':
    sys.exit(main())
