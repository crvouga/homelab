import unittest
import subprocess
import sys
from pathlib import Path
from pin_examples import synchronize_snapshot_examples


class SnapshotExamples(unittest.TestCase):
    def setUp(self):
        self.policy = {
            'packages': {'package': '1.0-2'},
            'browser': {'packages': {'library': '2.0-3'}},
            'releases': [
                {'release': '00.00'},
                {'release': '00.01', 'packages': {'package': '3.0-4'},
                 'browserPackages': {'library': '4.0-5'}},
            ],
        }
        self.feature = (
            'Unrelated text\n'
            '    | release | package | version | library | libraryVersion |\n'
            '    | 00.00 | package | old | library | old |\n'
            '    | 00.01 | package | old | library | old |\n'
            '\nEnd\n'
        )

    def test_snapshot_entrypoint_loads_its_helper_in_isolated_python(self):
        script = Path(__file__).with_name('snapshot-pins.py')
        subprocess.run([sys.executable, '-I', '-c',
                        'import runpy, sys; module = runpy.run_path(sys.argv[1]); assert callable(module["synchronize_snapshot_examples"])',
                        str(script)], check=True, capture_output=True, timeout=10)

    def test_advanced_common_and_release_pins_reach_explicit_examples(self):
        updated = synchronize_snapshot_examples(self.feature, self.policy)
        rows = [[cell.strip() for cell in line.strip().strip('|').split('|')]
                for line in updated.splitlines() if line.strip().startswith('|')]
        self.assertEqual(rows[1:], [
            ['00.00', 'package', '1.0-2', 'library', '2.0-3'],
            ['00.01', 'package', '3.0-4', 'library', '4.0-5'],
        ])
        self.assertTrue(updated.startswith('Unrelated text\n'))
        self.assertTrue(updated.endswith('\nEnd\n'))

    def test_refresh_is_idempotent(self):
        updated = synchronize_snapshot_examples(self.feature, self.policy)
        self.assertEqual(synchronize_snapshot_examples(updated, self.policy), updated)

    def test_unknown_release_or_package_requires_a_review(self):
        for bad in (self.feature.replace('00.01', '00.02'),
                    self.feature.replace('| package | old', '| unknown | old')):
            with self.subTest(feature=bad):
                with self.assertRaises(ValueError):
                    synchronize_snapshot_examples(bad, self.policy)

    def test_missing_or_ambiguous_table_requires_a_review(self):
        for bad in ('No examples', self.feature + self.feature):
            with self.subTest(feature=bad):
                with self.assertRaises(ValueError):
                    synchronize_snapshot_examples(bad, self.policy)


if __name__ == '__main__':
    unittest.main()
