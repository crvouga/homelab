"""Keep the first successful T3 loopback observation for the current boot."""

from http.client import HTTPConnection, HTTPException
import json
from pathlib import Path
import sys
import time


def answers(timeout: float) -> bool:
    connection = HTTPConnection('127.0.0.1', 3773, timeout=timeout)
    try:
        connection.request('GET', '/.well-known/t3/environment')
        response = connection.getresponse()
        if response.status != 200:
            return False
        identity = json.load(response)
        return isinstance(identity, dict) and isinstance(identity.get('environmentId'), str)
    except (OSError, HTTPException, ValueError):
        return False
    finally:
        connection.close()


def record_readiness(marker: Path, interval: float) -> None:
    while not marker.exists():
        if answers(interval):
            milliseconds = time.clock_gettime_ns(time.CLOCK_BOOTTIME) // 1_000_000
            # The user service is the sole writer. Publish the complete value at once.
            temporary = marker.with_suffix('.tmp')
            temporary.write_text(f'{milliseconds}\n', encoding='ascii')
            temporary.replace(marker)
            return
        time.sleep(interval)


if __name__ == '__main__':
    record_readiness(Path(sys.argv[1]), float(sys.argv[2]))
