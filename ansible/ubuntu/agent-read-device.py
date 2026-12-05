"""Resolve a worker home filesystem to the whole disk used by systemd I/O limits."""

import os
import re
import stat
import sys
from pathlib import Path


def read_device(home):
    # Like the disk collector, use st_dev so bind mounts and device aliases
    # identify the filesystem that actually backs this directory.
    device = os.stat(home).st_dev
    block = Path(f'/sys/dev/block/{os.major(device)}:{os.minor(device)}').resolve(strict=True)
    if (block / 'partition').exists():
        block = block.parent
    # Refuse stacked devices: the filesystem's device alone cannot establish
    # which underlying queues must be throttled.
    if any((block / 'slaves').iterdir()):
        raise ValueError
    number = (block / 'dev').read_text().strip()
    if not re.fullmatch(r'[1-9][0-9]*:[0-9]+', number):
        raise ValueError
    node = Path('/dev/block', number)
    info = node.stat()
    if not stat.S_ISBLK(info.st_mode) or f'{os.major(info.st_rdev)}:{os.minor(info.st_rdev)}' != number:
        raise ValueError
    return number


if __name__ == '__main__':
    try:
        print(read_device(sys.argv[1]))
    except (OSError, ValueError):
        sys.exit('AGENT_READ_DEVICE_UNRESOLVED')
