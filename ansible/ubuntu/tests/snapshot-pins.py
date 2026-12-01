"""Every Ubuntu package ansible/ubuntu/policy.json pins exists, at exactly its
pinned version, in the snapshot the policy names: for every accepted release
and architecture. A pin moved without its snapshot (or a snapshot moved past
a pin) fails here instead of on a machine, where the baseline finds no
installation candidate.

    python3 ansible/ubuntu/tests/snapshot-pins.py

Reads the Packages indexes of snapshot.ubuntu.com; changes nothing.
"""
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import os
import subprocess
import gzip
import json
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request

# CI uses Python isolated mode, which deliberately omits the script directory
# from sys.path. Load only this tracked sibling rather than adding search paths.
_spec = importlib.util.spec_from_file_location('pin_examples', Path(__file__).with_name('pin_examples.py'))
_examples = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_examples)
synchronize_snapshot_examples = _examples.synchronize_snapshot_examples

POLICY = Path(__file__).resolve().parents[1] / 'policy.json'
AUDIT_FEATURE = Path(__file__).resolve().parents[3] / 'features/machines/worker-audit.feature'
COMPONENTS = ('main', 'universe', 'restricted', 'multiverse')
ATTEMPTS = 6
# The snapshot service answers 503 for minutes at a time when it is degraded:
# back off exponentially (about four minutes in all) and honour Retry-After.
BACKOFF_SECONDS = 10
MAX_DELAY_SECONDS = 90
# Few enough parallel fetches to stay polite to a mirror that is struggling.
WORKERS = 4


def cache_path(url):
    """Where a fetched index is kept. The URL names the pinned snapshot date,
    so a hit cannot be a newer or older snapshot than the policy."""
    configured = os.environ.get('SNAPSHOT_CACHE')
    directory = Path(configured).expanduser() if configured else Path.home() / '.cache' / 'homelab-snapshot-indexes'
    directory.mkdir(parents=True, exist_ok=True)
    return directory / hashlib.sha256(url.encode()).hexdigest()


def fetch(url):
    """The body at url, from the snapshot cache or the mirror."""
    cached = cache_path(url)
    if cached.is_file():
        return cached.read_bytes()
    body = fetch_remote(url)
    temporary = Path(str(cached) + '.part')
    temporary.write_bytes(body)
    temporary.replace(cached)
    return body


def retry_delay(attempt, retry_after=None):
    """Seconds to wait after a failed attempt (1-based): the server's
    Retry-After when it names a number of seconds, otherwise an exponential
    backoff; either way never more than MAX_DELAY_SECONDS."""
    try:
        requested = float(retry_after) if retry_after is not None else None
    except ValueError:
        requested = None
    if requested is not None and requested >= 0:
        return min(requested, MAX_DELAY_SECONDS)
    return min(BACKOFF_SECONDS * 2 ** (attempt - 1), MAX_DELAY_SECONDS)


def fetch_remote(url, opener=urllib.request.urlopen, sleep=time.sleep):
    """The body at url, retrying the mirror's transient 5xx and timeouts."""
    for attempt in range(1, ATTEMPTS + 1):
        retry_after = None
        try:
            with opener(url, timeout=120) as response:
                return response.read()
        except urllib.error.HTTPError as error:
            if error.code < 500 or attempt == ATTEMPTS:
                raise
            retry_after = error.headers.get('Retry-After') if error.headers else None
        except (urllib.error.URLError, TimeoutError):
            if attempt == ATTEMPTS:
                raise
        sleep(retry_delay(attempt, retry_after))


def versions(snapshot, codename, architecture):
    """Every version of every package the snapshot offers this release."""
    urls = [
        f'https://snapshot.ubuntu.com/ubuntu/{snapshot}/dists/{suite}/{component}/binary-{architecture}/Packages.gz'
        for suite in (codename, f'{codename}-updates', f'{codename}-security')
        for component in COMPONENTS
    ]
    found = {}
    with ThreadPoolExecutor(WORKERS) as pool:
        for body in pool.map(fetch, urls):
            index = gzip.decompress(body).decode()
            name = None
            for line in index.splitlines():
                if line.startswith('Package: '):
                    name = line[len('Package: '):]
                elif line.startswith('Version: ') and name:
                    found.setdefault(name, set()).add(line[len('Version: '):])
    return found


def advance(policy):
    # Yesterday's immutable UTC snapshot, once for all suites and architectures.
    snapshot = (datetime.now(timezone.utc) - timedelta(days=1)).strftime('%Y%m%dT000000Z')
    changed = 0
    for release in policy['releases']:
        offers = [versions(snapshot, release['codename'], arch) for arch in release['architectures']]
        groups = (release.get('packages', policy['packages']),
                  release.get('browserPackages', policy['browser']['packages']),
                  release['screenSharingPackages'])
        for group in groups:
            for name, previous in group.items():
                common = set.intersection(*(offered.get(name, set()) for offered in offers))
                if not common:
                    raise ValueError('No common version of ' + name + ' for Ubuntu ' + release['release'])
                newest = next(iter(common))
                for candidate in common:
                    if subprocess.run(['dpkg', '--compare-versions', candidate, 'gt', newest]).returncode == 0:
                        newest = candidate
                if subprocess.run(['dpkg', '--compare-versions', newest, 'lt', previous]).returncode == 0:
                    raise ValueError('Refusing a package downgrade for ' + name)
                if newest != previous:
                    group[name] = newest
                    changed += 1
    examples = AUDIT_FEATURE.read_text()
    updated_examples = synchronize_snapshot_examples(examples, policy)
    if changed:
        policy['snapshot'] = snapshot
        POLICY.write_text(json.dumps(policy, indent=2) + '\n')
    if updated_examples != examples:
        AUDIT_FEATURE.write_text(updated_examples)
    print(f'Ubuntu snapshot: {changed} pins advanced')
    return 0


def main():
    policy = json.loads(POLICY.read_text())
    if sys.argv[1:] == ['--sync-examples']:
        AUDIT_FEATURE.write_text(synchronize_snapshot_examples(AUDIT_FEATURE.read_text(), policy))
        print('Ubuntu snapshot examples synchronized')
        return 0
    if sys.argv[1:] == ['--advance']:
        return advance(policy)
    missing = []
    for release in policy['releases']:
        # The same merge src/platform/ubuntu-release.ts makes.
        pins = {
            **release['screenSharingPackages'],
            **policy['packages'], **release.get('packages', {}),
            **policy['browser']['packages'], **release.get('browserPackages', {}),
        }
        for architecture in release['architectures']:
            offered = versions(policy['snapshot'], release['codename'], architecture)
            absent = [(name, version) for name, version in pins.items() if version not in offered.get(name, ())]
            for name, version in absent:
                missing.append(f"Ubuntu {release['release']} {architecture}: {name}={version} is not in snapshot {policy['snapshot']}, which offers {', '.join(sorted(offered.get(name, []))) or 'no version'}")
            print(f"Ubuntu {release['release']} {architecture}: {len(pins) - len(absent)} of {len(pins)} pins are in snapshot {policy['snapshot']}", flush=True)
    for line in missing:
        print(f'::error::{line}')
    return 1 if missing else 0


if __name__ == '__main__':
    sys.exit(main())
