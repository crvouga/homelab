#!/usr/bin/python3
"""Apply a bounded, hardware-supported CPU policy; never control fans or limits."""
import argparse
from pathlib import Path


def desired(profile):
    root = Path('/sys/devices/system/cpu/cpufreq')
    policies = sorted(root.glob('policy*'))
    if not policies:
        raise ValueError('No CPU frequency policies exposed')
    product = Path('/sys/class/dmi/id/product_name').read_text().strip()
    writes = []
    if profile == 'amd':
        if product != 'MS-A2' or '9955HX' not in Path('/proc/cpuinfo').read_text():
            raise ValueError('Untested AMD hardware')
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'amd-pstate-epp':
                raise ValueError('Unexpected AMD driver')
            if 'balance_power' not in (p / 'energy_performance_available_preferences').read_text().split():
                raise ValueError('Required EPP unavailable')
            if 'powersave' not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            writes.extend([
                (p / 'scaling_governor', 'powersave'),
                (p / 'energy_performance_preference', 'balance_power'),
                (p / 'scaling_min_freq', (p / 'cpuinfo_min_freq').read_text().strip()),
                (p / 'boost', '1'),
            ])
    else:
        if product != 'Mac14,13':
            raise ValueError('Untested Apple hardware')
        for p in policies:
            if (p / 'scaling_driver').read_text().strip() != 'apple-cpufreq':
                raise ValueError('Unexpected Apple driver')
            if 'schedutil' not in (p / 'scaling_available_governors').read_text().split():
                raise ValueError('Required governor unavailable')
            writes.append((p / 'scaling_governor', 'schedutil'))
    # Read every target before writing anything: a missing ABI fails preflight.
    return [(path, value, path.read_text().strip()) for path, value in writes]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('profile', choices=['amd', 'apple'])
    parser.add_argument('--inspect', action='store_true')
    args = parser.parse_args()
    writes = desired(args.profile)
    drift = any(value != current for _, value, current in writes)
    if not args.inspect:
        for path, value, current in writes:
            if value != current:
                path.write_text(value)
    print('drift' if drift else 'converged')


if __name__ == '__main__':
    main()
