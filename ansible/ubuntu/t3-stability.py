"""Expose the watchdog stability verdict as a systemd oneshot result."""

import json
import sys
import time
from collections import deque


def main():
    path, log_lines, restart_limit, probe_ms, probe_fraction, min_probes = sys.argv[1:]
    since = time.time() - 86400
    restarts = probes = slow = 0
    try:
        with open(path, encoding="utf-8", errors="replace") as log:
            lines = deque(log, maxlen=int(log_lines))
    except FileNotFoundError:
        lines = ()
    except OSError:
        print("The T3 watchdog log could not be read.", file=sys.stderr)
        return 2

    for line in lines:
        try:
            record = json.loads(line)
        except ValueError:
            continue
        if not isinstance(record, dict):
            continue
        stamp = record.get("t")
        if type(stamp) not in (int, float) or not stamp >= since:
            continue
        if record.get("event") == "restarted" and record.get("cause") == "unresponsive":
            restarts += 1
        if record.get("event") == "probe" and record.get("ok") is True:
            duration = record.get("ms")
            if type(duration) in (int, float):
                probes += 1
                slow += duration > int(probe_ms)

    print(f"T3 watchdog in the last 24 hours: {restarts} unresponsive restarts, "
          f"{slow} slow probes out of {probes}.")
    return int(restarts > int(restart_limit) or
               (probes >= int(min_probes) and slow / probes > float(probe_fraction)))


if __name__ == "__main__":
    sys.exit(main())
