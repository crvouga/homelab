#!/usr/bin/env python3
"""A launchd stand-in; every mutation is confined to the scenario directory."""
import json
import sys
from pathlib import Path

root = Path(__file__).parent
path = root / 'state.json'
state = json.loads(path.read_text())
operation, label = sys.argv[1:]
with (root / 'calls').open('a') as log:
    log.write(operation + ' ' + label + '\n')
legacy = label.endswith('/dev.devfleet.beszel-agent')
if operation == 'print':
    if legacy:
        sys.exit(0 if state['legacy'] else 1)
    if state['replacement'] == 'missing':
        sys.exit(1)
    print('state = ' + ('waiting' if state['replacement'] == 'waiting' else 'running'))
    print('pid = ' + str(state['pid']))
elif operation == 'bootout' and legacy:
    state['legacy'] = False
    if state['replacement'] == 'changes':
        state['pid'] += 1
    path.write_text(json.dumps(state))
else:
    sys.exit(99)
