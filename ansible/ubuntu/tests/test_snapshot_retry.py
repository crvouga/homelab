import importlib.util
import unittest
import urllib.error
from email.message import Message
from pathlib import Path

_spec = importlib.util.spec_from_file_location('snapshot_pins', Path(__file__).with_name('snapshot-pins.py'))
pins = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pins)


def unavailable(retry_after=None):
    headers = Message()
    if retry_after is not None:
        headers['Retry-After'] = retry_after
    return urllib.error.HTTPError('https://snapshot.example/', 503, 'Service Unavailable', headers, None)


class Body:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def read(self):
        return b'index'


class SnapshotRetry(unittest.TestCase):
    def test_backoff_grows_and_is_capped(self):
        delays = [pins.retry_delay(attempt) for attempt in range(1, pins.ATTEMPTS)]
        self.assertEqual(delays, sorted(delays))
        self.assertGreaterEqual(sum(delays), 180)
        self.assertLessEqual(max(delays), pins.MAX_DELAY_SECONDS)

    def test_retry_after_seconds_are_honoured_within_the_cap(self):
        self.assertEqual(pins.retry_delay(1, '30'), 30)
        self.assertEqual(pins.retry_delay(1, '3600'), pins.MAX_DELAY_SECONDS)
        self.assertEqual(pins.retry_delay(2, 'Wed, 21 Oct 2015 07:28:00 GMT'), pins.retry_delay(2))

    def test_a_degraded_mirror_that_recovers_is_read(self):
        answers = [unavailable(), unavailable('7'), Body()]
        slept = []

        def opener(url, timeout):
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        self.assertEqual(pins.fetch_remote('u', opener=opener, sleep=slept.append), b'index')
        self.assertEqual(slept, [pins.retry_delay(1), 7])

    def test_a_client_error_is_not_retried(self):
        slept = []

        def opener(url, timeout):
            raise urllib.error.HTTPError('u', 404, 'Not Found', Message(), None)

        with self.assertRaises(urllib.error.HTTPError):
            pins.fetch_remote('u', opener=opener, sleep=slept.append)
        self.assertEqual(slept, [])

    def test_an_outage_that_outlasts_every_attempt_fails(self):
        calls = []

        def opener(url, timeout):
            calls.append(url)
            raise unavailable()

        with self.assertRaises(urllib.error.HTTPError):
            pins.fetch_remote('u', opener=opener, sleep=lambda seconds: None)
        self.assertEqual(len(calls), pins.ATTEMPTS)


if __name__ == '__main__':
    unittest.main()
