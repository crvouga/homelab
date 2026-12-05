#!/usr/bin/python3
"""Recover an unattended worker that loses tailnet or network connectivity.

Managed by homelab converge: ansible/ubuntu/tasks/services.yml installs it as
personal-fleet-connectivity-watchdog.service, started every minute by
personal-fleet-connectivity-watchdog.timer.

A remote worker with no physical console access can lose connectivity when
tailscaled wedges, NetworkManager drops Wi-Fi or DHCP, or a NIC/Wi-Fi driver
freezes while the kernel stays alive. This watchdog escalates in two bounded
stages and never acts on an unauthenticated node:

  1. Online (`BackendState == "Running"` and `Self.Online == true`): clears any
     recorded outage and exits 0.
  2. Unauthenticated (`NeedsLogin`, `NeedsMachineAuth`, `NoState`): clears any
     recorded outage and exits 0; auth state is never fixed by restarting or
     rebooting.
  3. Offline for at least `--restart-after-minutes`: restarts `tailscaled`
     (and, when no default route exists, restarts the active network manager).
     Repeats at most once per `--restart-after-minutes` window.
  4. Still offline for at least `--reboot-after-minutes` AND uptime is at least
     `--min-uptime-minutes` (and not inside a container): reboots the worker so
     wedged network hardware or drivers come back cleanly. The minimum uptime
     prevents reboot loops during prolonged upstream outages.
"""
import argparse
import json
import os
import subprocess
import sys
import time

UPTIME_PATH = '/proc/uptime'
UNAUTHENTICATED_STATES = frozenset({'NeedsLogin', 'NeedsMachineAuth', 'NoState'})


def say(message):
    print(message, flush=True)


def read_uptime_minutes(path):
    try:
        with open(path, encoding='utf-8') as handle:
            return float(handle.read().split()[0]) / 60.0
    except (OSError, ValueError, IndexError):
        return 0.0


def load_state(path):
    try:
        with open(path, encoding='utf-8') as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(path, state):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp = f'{path}.tmp.{os.getpid()}'
    with open(tmp, 'w', encoding='utf-8') as handle:
        json.dump(state, handle)
    os.replace(tmp, path)


def clear_state(path):
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def tailscale_state(command):
    """Return ('online', ...), ('unauthenticated', ...), or ('offline', ...)."""
    try:
        result = subprocess.run(
            command, capture_output=True, text=True, timeout=15
        )
    except (OSError, subprocess.SubprocessError) as error:
        return ('offline', f'tailscale status failed: {error.__class__.__name__}')
    if result.returncode != 0:
        return ('offline', f'tailscale status exited {result.returncode}')
    try:
        payload = json.loads(result.stdout)
    except ValueError:
        return ('offline', 'tailscale status returned unreadable JSON')
    backend = str(payload.get('BackendState') or '')
    if backend in UNAUTHENTICATED_STATES:
        return ('unauthenticated', f'tailscale BackendState={backend}')
    self_node = payload.get('Self')
    online = isinstance(self_node, dict) and self_node.get('Online') is True
    if backend == 'Running' and online:
        return ('online', 'tailscale Running and Online')
    return ('offline', f'tailscale BackendState={backend or "unknown"} Online={online}')


def has_default_route(ip_command):
    for family in ('-4', '-6'):
        try:
            result = subprocess.run(
                [*ip_command, family, 'route', 'show', 'default'],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if result.returncode == 0 and result.stdout.strip():
                return True
        except (OSError, subprocess.SubprocessError):
            continue
    return False


def is_container(detect_virt_command):
    try:
        result = subprocess.run(
            [*detect_virt_command, '--container'],
            capture_output=True,
            text=True,
            timeout=5,
        )
        return result.returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def restart_network_services(systemctl, ip_command, force_network_manager=False):
    restarted = []
    if force_network_manager or not has_default_route(ip_command):
        chosen = None
        for probe in ('is-active', 'is-enabled'):
            for unit in ('NetworkManager.service', 'systemd-networkd.service'):
                try:
                    check = subprocess.run(
                        [*systemctl, probe, unit],
                        capture_output=True,
                        text=True,
                        timeout=10,
                    )
                    if check.returncode == 0:
                        chosen = unit
                        break
                except (OSError, subprocess.SubprocessError):
                    continue
            if chosen:
                break
        if chosen:
            try:
                subprocess.run(
                    [*systemctl, 'restart', chosen],
                    capture_output=True,
                    timeout=30,
                )
                restarted.append(chosen)
            except (OSError, subprocess.SubprocessError):
                pass
    try:
        subprocess.run(
            [*systemctl, 'restart', 'tailscaled.service'],
            capture_output=True,
            timeout=30,
        )
        restarted.append('tailscaled.service')
    except (OSError, subprocess.SubprocessError):
        pass
    return restarted


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--state', required=True)
    parser.add_argument('--restart-after-minutes', type=float, required=True)
    parser.add_argument('--reboot-after-minutes', type=float, required=True)
    parser.add_argument('--min-uptime-minutes', type=float, required=True)
    parser.add_argument('--uptime', default=UPTIME_PATH)
    parser.add_argument('--now', type=float, default=None)
    parser.add_argument(
        '--tailscale-status-command',
        nargs='+',
        default=['/usr/bin/tailscale', 'status', '--json'],
    )
    parser.add_argument('--systemctl', nargs='+', default=['/usr/bin/systemctl'])
    parser.add_argument('--ip-command', nargs='+', default=['/usr/sbin/ip'])
    parser.add_argument(
        '--detect-virt-command', nargs='+', default=['/usr/bin/systemd-detect-virt']
    )
    parser.add_argument(
        '--reboot-command', nargs='+', default=['/usr/bin/systemctl', 'reboot']
    )
    args = parser.parse_args()

    now = time.time() if args.now is None else args.now
    status, detail = tailscale_state(args.tailscale_status_command)
    if status in ('online', 'unauthenticated'):
        clear_state(args.state)
        say(f'Healthy ({status}): {detail}.')
        return 0

    state = load_state(args.state)
    first_offline = state.get('firstOfflineAt')
    if not isinstance(first_offline, (int, float)) or first_offline > now:
        first_offline = now
        state = {'firstOfflineAt': first_offline, 'lastRestartAt': None}

    offline_minutes = (now - first_offline) / 60.0
    if offline_minutes >= args.reboot_after_minutes:
        uptime_minutes = read_uptime_minutes(args.uptime)
        if uptime_minutes < args.min_uptime_minutes:
            save_state(args.state, state)
            say(
                f'Offline for {int(offline_minutes)}m ({detail}); '
                f'uptime {int(uptime_minutes)}m below minimum {int(args.min_uptime_minutes)}m, deferring reboot.'
            )
            return 0
        if is_container(args.detect_virt_command):
            save_state(args.state, state)
            say(
                f'Offline for {int(offline_minutes)}m ({detail}); container cannot reboot host.'
            )
            return 0
        clear_state(args.state)
        say(
            f'Offline for {int(offline_minutes)}m ({detail}) with uptime {int(uptime_minutes)}m: rebooting.'
        )
        return subprocess.run(args.reboot_command).returncode

    last_restart = state.get('lastRestartAt')
    since_restart = (
        (now - last_restart) / 60.0
        if isinstance(last_restart, (int, float)) and last_restart <= now
        else None
    )
    if offline_minutes >= args.restart_after_minutes and (
        since_restart is None or since_restart >= args.restart_after_minutes
    ):
        restarted = restart_network_services(args.systemctl, args.ip_command)
        state['lastRestartAt'] = now
        save_state(args.state, state)
        say(
            f'Offline for {int(offline_minutes)}m ({detail}): restarted {", ".join(restarted) or "none"}.'
        )
        return 0

    save_state(args.state, state)
    say(f'Offline for {int(offline_minutes)}m ({detail}): waiting before recovery.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
