"""The heavy tool queue: slots follow the cores, a tool waits instead of
failing, and a worker under pressure admits nothing new."""
import importlib.util
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('heavy', Path(__file__).parents[1] / 'heavy.py')
HEAVY = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(HEAVY)

POLICY = dict(coresPerSlot=8, pressureThreshold=60, maxWaitSeconds=5, reportEverySeconds=2)


class Clock:
    def __init__(self):
        self.now = 0

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class Queue(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.proc = self.root / 'proc'
        (self.proc / 'pressure').mkdir(parents=True)
        self.set_pressure(0, 0)
        self.said = []
        self.clock = Clock()

    def set_pressure(self, cpu, io):
        for kind, value in (('cpu', cpu), ('io', io)):
            (self.proc / 'pressure' / kind).write_text(
                'some avg10=%.2f avg60=0.00 avg300=0.00 total=0\n' % value)

    def wait(self, cpus=32):
        return HEAVY.queue(POLICY, self.root / 'slots', self.proc, cpus, 'gradle',
                           self.said.append, self.clock, self.clock.sleep)

    def test_slots_follow_the_cores(self):
        self.assertEqual([HEAVY.slot_count(POLICY, cpus) for cpus in (2, 8, 12, 32, 64)], [1, 1, 1, 4, 8])

    def test_a_free_slot_is_taken_without_waiting(self):
        handle, waited = self.wait()
        self.assertIsNotNone(handle)
        self.assertEqual((waited, self.said), (0, []))
        handle.close()

    def test_a_tool_waits_for_a_slot_and_says_so(self):
        held = [self.wait()[0] for _ in range(4)]
        handle, waited = self.wait()
        self.assertIsNone(handle)
        self.assertEqual(waited, 5)
        self.addCleanup(lambda: [lock.close() for lock in held[1:]])
        self.assertTrue(self.said[0].startswith('HEAVY_QUEUED: gradle waits for one of 4 slots (4 busy)'))
        self.assertTrue(any(line.startswith('HEAVY_WAITING') for line in self.said))
        self.assertTrue(self.said[-1].startswith('HEAVY_QUEUE_TIMEOUT'))
        held[0].close()
        handle, _ = self.wait()
        self.assertIsNotNone(handle)
        for lock in held[1:] + [handle]:
            lock.close()

    def test_a_released_slot_is_taken_by_the_next_tool(self):
        first = self.wait(8)[0]
        calls = []

        def release(seconds):
            calls.append(seconds)
            first.close()
            self.clock.now += seconds

        handle, waited = HEAVY.queue(POLICY, self.root / 'slots', self.proc, 8, 'tsc',
                                     self.said.append, self.clock, release)
        self.assertIsNotNone(handle)
        self.assertEqual(waited, 1)
        handle.close()

    def test_pressure_holds_new_jobs_although_a_slot_is_free(self):
        self.set_pressure(75, 0)
        handle, _ = self.wait()
        self.assertIsNone(handle)
        self.assertIn('the worker is under pressure', self.said[0])

    def test_io_pressure_holds_new_jobs_too(self):
        self.set_pressure(0, 61)
        self.assertGreater(HEAVY.pressure(self.proc), 60)
        self.assertIsNone(self.wait()[0])

    def test_unreadable_pressure_does_not_hold_anything(self):
        self.assertEqual(HEAVY.pressure(self.root / 'missing'), 0.0)


if __name__ == '__main__':
    unittest.main()
