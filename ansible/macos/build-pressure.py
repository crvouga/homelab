#!/usr/bin/python3
"""Keeps managed builds from starving the manager's desktop.

A simulator build starts helpers that run at the priority of a foreground
app: the media analysis and poster helpers of the simulator runtime (children
of launchd_sim) and Xcode's build services (children of xcodebuild). Several
at once take most cores and the browser stalls. This job, run by launchd every
few seconds, puts exactly those helpers into background scheduling and lowers
their priority. A process that replaces another (a new helper) is found on the
next pass, which is why it is a job and not a one-time adjustment.

Only a process whose own name and whose direct parent's name both match a rule
of the policy is touched. The host's media analysis daemon (a child of
launchd), browsers, foreground apps and unrelated simulators never match.
Nothing is killed, paused or limited by a hard cap: background scheduling
yields to other work and gives the cores back when they are idle.

Each pass writes a report of what it matched, what it changed and which
control the system did not support, for `homelab check` to read.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import time

CONTROLS = ('taskpolicy', 'renice')


def processes(run=subprocess.run):
    """Every process as (pid, ppid, nice, command name)."""
    result = run(['/bin/ps', '-axo', 'pid=,ppid=,nice=,comm='],
                 capture_output=True, text=True, check=False)
    found = []
    for line in result.stdout.splitlines():
        parts = line.split(None, 3)
        if len(parts) != 4 or not all(p.lstrip('-').isdigit() for p in parts[:3]):
            continue
        found.append((int(parts[0]), int(parts[1]), int(parts[2]),
                      os.path.basename(parts[3].strip())))
    return found


def matching(listing, rules, own_pid):
    """The processes a rule names whose direct parent a rule names too."""
    names = {pid: name for pid, _ppid, _nice, name in listing}
    chosen = []
    for pid, ppid, nice, name in listing:
        if pid <= 1 or pid == own_pid:
            continue
        for rule in rules:
            if (re.fullmatch(rule['name'], name)
                    and names.get(ppid) == rule['parent']):
                chosen.append((pid, nice, name))
                break
    return chosen


def adjust(pid, priority, run=subprocess.run):
    """Background scheduling, then a lower priority. Returns each control's
    outcome: 'ok', 'gone' (the process ended first), 'unsupported' or 'failed'."""
    outcome = {}
    for control, command in (
            ('taskpolicy', ['/usr/sbin/taskpolicy', '-b', '-p', str(pid)]),
            ('renice', ['/usr/bin/renice', str(priority), '-p', str(pid)])):
        try:
            result = run(command, capture_output=True, text=True, check=False)
        except (FileNotFoundError, PermissionError):
            outcome[control] = 'unsupported'
            continue
        if result.returncode == 0:
            outcome[control] = 'ok'
        elif re.search(r'no such process|not found|ESRCH', result.stderr, re.I):
            outcome[control] = 'gone'
        elif re.search(r'not supported|unrecognized|invalid option|usage', result.stderr, re.I):
            outcome[control] = 'unsupported'
        else:
            outcome[control] = 'failed'
    return outcome


def run_pass(policy, run=subprocess.run, now=time.time, own_pid=None):
    own_pid = os.getpid() if own_pid is None else own_pid
    listing = processes(run)
    chosen = matching(listing, policy['background'], own_pid)
    step = policy['niceStep']
    ceiling = policy['niceCeiling']
    report = {'version': 1, 'time': int(now()), 'intervalSeconds': policy['intervalSeconds'],
              'matched': len(chosen), 'adjusted': 0, 'alreadyBackground': 0,
              'failed': 0, 'controls': {name: 'ok' for name in CONTROLS}}
    for pid, nice, _name in chosen:
        if nice >= ceiling:
            report['alreadyBackground'] += 1
            continue
        outcome = adjust(pid, min(nice + step, ceiling), run)
        for control, state in outcome.items():
            if state in ('unsupported', 'failed'):
                report['controls'][control] = state
        if all(state in ('ok', 'gone') for state in outcome.values()):
            report['adjusted'] += 1
        else:
            report['failed'] += 1
    return report


def write_report(path, report):
    directory = os.path.dirname(path)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    handle, temporary = tempfile.mkstemp(dir=directory, prefix='.build-pressure-')
    with os.fdopen(handle, 'w') as out:
        json.dump(report, out)
    os.replace(temporary, path)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('--policy', required=True,
                        help='the build pressure policy of ansible/macos/policy.json, as JSON')
    parser.add_argument('--report', required=True)
    args = parser.parse_args(argv)
    policy = json.loads(args.policy)
    report = run_pass(policy)
    write_report(args.report, report)
    return 0


if __name__ == '__main__':
    sys.exit(main())
