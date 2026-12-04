"""Read-only Ubuntu probe, sent over stdin by the manager."""

from concurrent.futures import ThreadPoolExecutor
import json
import subprocess


def routes(family, *args):
    proc = subprocess.run(
        ["ip", "-j", family, "route", *args], capture_output=True, timeout=1
    )
    return json.loads(proc.stdout) if proc.returncode == 0 else []


def reachable(url, dev=None):
    interface = ["--interface", "if!" + dev] if dev else []
    result = subprocess.run(
        ["curl", "--disable", "--noproxy", "*", "--silent", "--head",
         "--output", "/dev/null", "--max-time", "2", *interface, url],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3,
    )
    return result.returncode == 0


def family_result(family, address):
    # The kernel lookup includes policy routing. A worker may have only
    # one usable address family.
    selected = routes(family, "get", address)
    if not selected:
        return None
    url = f"https://[{address}]/" if family == "-6" else f"https://{address}/"
    if reachable(url):
        return "pass"

    chosen = selected[0]
    table = str(chosen.get("table", "main"))
    defaults = sorted(routes(family, "show", "table", table, "default"),
                      key=lambda route: route.get("metric", 0))
    primary = next((r for r in defaults if r.get("dev") == chosen.get("dev")
                    and r.get("gateway") == chosen.get("gateway")), None)
    if not primary or not primary.get("dev"):
        return "fail"

    detail = f'fail {primary["dev"]} {primary.get("metric", 0)}'
    alternatives = {}
    for route in defaults:
        if route.get("dev") and route["dev"] != primary["dev"]:
            alternatives.setdefault(route["dev"], route)
    with ThreadPoolExecutor(max_workers=4) as pool:
        probes = [(route, pool.submit(reachable, url, route["dev"]))
                  for route in list(alternatives.values())[:4]]
        for route, result in probes:
            if result.result():
                return detail + f' {route["dev"]} {route.get("metric", 0)}'
    return detail


def main():
    with ThreadPoolExecutor() as pool:
        v4 = pool.submit(family_result, "-4", "1.1.1.1")
        v6 = pool.submit(family_result, "-6", "2606:4700:4700::1111")
        results = [task.result() for task in (v4, v6)]
    # Prefer a failure with an identified primary and working alternate.
    failures = [r for r in results if r and r.startswith("fail")]
    if failures:
        print(max(failures, key=lambda r: len(r.split())))
    else:
        print("pass" if "pass" in results else "fail")


if __name__ == "__main__":
    main()
