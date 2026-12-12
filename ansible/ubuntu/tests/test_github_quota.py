import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch


SPEC = importlib.util.spec_from_file_location('reader', Path(__file__).parents[2] / 'github/read.py')
READER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(READER)


class GitHubQuota(unittest.TestCase):
    def test_only_status_reads(self):
        self.assertEqual(READER.endpoint(['owner/project', '12']), 'repos/owner/project/pulls/12')
        for target in ['../issues', '12?foo', '-1', '']:
            with self.assertRaises(ValueError):
                READER.endpoint(['owner/project', target])

    def test_reserve_and_retry_after(self):
        headers = {'X-RateLimit-Remaining': '499', 'X-RateLimit-Limit': '5000', 'X-RateLimit-Reset': '500'}
        self.assertEqual(READER.cooldown(200, headers, '', 100, 0), 500)
        self.assertEqual(READER.cooldown(429, {'Retry-After': '180'}, '', 100, 0), 280)
        self.assertEqual(READER.cooldown(403, {}, 'secondary rate limit', 100, 2), 340)
        self.assertEqual(READER.cooldown(403, {}, 'permission denied', 100, 0), 0)

    def test_cooldown_stops_other_readers(self):
        response = subprocess.CompletedProcess([], 1, 'HTTP/2.0 429 Too Many Requests\nRetry-After: 180\n\n{}')
        with tempfile.TemporaryDirectory() as home, patch.object(Path, 'home', return_value=Path(home)), \
                patch.object(subprocess, 'run', return_value=response) as run:
            first = READER.read('repos/owner/project/pulls/1')
            self.assertIn('retryAt', first)
            self.assertEqual(READER.read('repos/owner/project/pulls/2'), first)
            run.assert_called_once()
            self.assertIn('--cache', run.call_args.args[0])
