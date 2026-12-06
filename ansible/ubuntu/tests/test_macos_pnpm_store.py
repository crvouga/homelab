import runpy
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


gc = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'disk-gc.py'))


class MacOSStoreTest(unittest.TestCase):
    def test_both_stores_are_measured_and_reported(self):
        with tempfile.TemporaryDirectory() as temp, patch.object(sys, 'platform', 'darwin'):
            home = str(Path(temp).resolve())
            for root in ('.local/share/pnpm/store', 'Library/pnpm/store'):
                store = Path(home, root, 'v10')
                store.mkdir(parents=True)
                (store / 'blob').write_bytes(b'x' * 1048576)
            args = SimpleNamespace(store_cap=[('pnpm', 4)], dry_run=True, mise=None)
            _, states = gc['prune_stores'](args, home, False)
            self.assertEqual(states, {'v10': 'below-cap', 'Library/pnpm/store/v10': 'below-cap'})
            self.assertGreaterEqual(gc['measure'](home, [], lambda: None)['storesMiB'], 2)
            default = str(Path(home, '.local/share/pnpm/store'))
            with patch.object(sys, 'platform', 'linux'):
                self.assertEqual(list(gc['store_paths'](home, 'pnpm')), [default])
            library = Path(home, 'Library')
            moved = library.rename(Path(home, 'moved'))
            library.symlink_to(moved)
            self.assertEqual(list(gc['store_paths'](home, 'pnpm')), [default])
