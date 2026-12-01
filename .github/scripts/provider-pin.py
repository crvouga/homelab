"""Resolve one stable provider release centrally, then lock all its platforms."""
import json
from pathlib import Path
import re
import subprocess
import sys
import tomllib
from urllib.request import urlopen

PACKAGES = {
    'codex': ('codex', '@openai/codex'),
    'claude': ('claude', '@anthropic-ai/claude-code'),
    'gemini': ('gemini', '@google/gemini-cli'),
    'copilot': ('copilot', '@github/copilot'),
    'opencode': ('aqua:anomalyco/opencode', 'opencode-ai'),
    'grok': ('http:grok', '@xai-official/grok'),
    # The install script names one dated build; the artifact URL embeds it.
    'cursor': ('http:cursor-agent', None),
}
PLATFORMS = {
    'linux-x64': 'linux_amd64', 'linux-arm64': 'linux_arm64',
    'macos-x64': 'darwin_amd64', 'macos-arm64': 'darwin_arm64',
}
CONFIG = Path('mise.toml')


def fetch(url):
    with urlopen(url, timeout=60) as response:
        return json.load(response)


def cursor_version():
    with urlopen('https://cursor.com/install', timeout=60) as response:
        text = response.read().decode()
    found = set(re.findall(
        r'downloads\.cursor\.com/lab/(\d{4}\.\d{2}\.\d{2}-[0-9a-f]+)/', text
    ))
    if len(found) != 1:
        raise ValueError('Cursor install script does not name one release')
    return found.pop()


def main(name):
    tool, package = PACKAGES[name]
    source = CONFIG.read_text()
    entry = tomllib.loads(source)['tools'][tool]
    previous = entry if isinstance(entry, str) else entry['version']
    if package:
        version = fetch('https://registry.npmjs.org/' + package + '/latest')['version']
    elif name == 'cursor':
        version = cursor_version()
    else:
        raise ValueError('No release source for ' + name)
    pattern = r'\d{4}\.\d{2}\.\d{2}-[0-9a-f]+' if name == 'cursor' else r'\d+\.\d+\.\d+'
    if not re.fullmatch(pattern, version):
        raise ValueError('Upstream latest is not a stable release')
    if version == previous:
        print(f'{name} {version} is current')
        return
    print(f'Resolved {name} {previous} -> {version}, verifying platform locks', file=sys.stderr)
    subprocess.run(['mise', 'lock', tool + '@' + version], check=True, stdout=sys.stderr)
    config = tomllib.loads(CONFIG.read_text())['tools'][tool]
    if (config if isinstance(config, str) else config['version']) != version:
        raise ValueError('mise did not update the exact provider pin')
    locks = tomllib.loads(Path('mise.lock').read_text())['tools'][tool]
    locked = next(row for row in locks if row['version'] == version)
    if 'aube' in locked:
        if not locked['aube']['digest'].startswith('sha256:') or not Path(locked['aube']['path']).exists():
            raise ValueError('Missing package dependency integrity lock')
    else:
        for platform in PLATFORMS:
            if not locked['platforms.' + platform].get('checksum'):
                raise ValueError('No integrity lock for ' + platform)
    print(f'{name} {previous} -> {version}')


if __name__ == '__main__':
    main(sys.argv[1])
