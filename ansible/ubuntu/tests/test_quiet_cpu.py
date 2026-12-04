"""Safety boundaries for the CPU policy adapter, against an isolated fake sysfs."""
import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'quiet-cpu.py'
spec = importlib.util.spec_from_file_location('quiet_cpu', SCRIPT)
quiet = importlib.util.module_from_spec(spec)
spec.loader.exec_module(quiet)


class QuietPolicySafety(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.patch = patch.object(quiet, 'Path', lambda p: self.root / str(p).lstrip('/'))
        self.patch.start()
        self.addCleanup(self.patch.stop)
        self.put('/sys/class/dmi/id/product_name', 'MS-A2')
        self.put('/proc/cpuinfo', 'AMD Ryzen 9 9955HX')
        self.domain(0)

    def put(self, name, value):
        p = self.root / name.lstrip('/')
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(value)
        return p

    def domain(self, index):
        base = f'/sys/devices/system/cpu/cpufreq/policy{index}/'
        for name, value in {
            'scaling_driver': 'amd-pstate-epp',
            'energy_performance_available_preferences': 'power balance_power balance_performance',
            'scaling_available_governors': 'powersave performance',
            'scaling_governor': 'powersave',
            'energy_performance_preference': 'balance_performance',
            'scaling_min_freq': '1493903',
            'cpuinfo_min_freq': '1219513',
            'boost': '1',
        }.items():
            self.put(base + name, value)

    def tree(self):
        return {str(p): p.read_text() for p in self.root.rglob('*') if p.is_file()}

    def test_unsupported_cpu_is_refused_without_writes(self):
        self.put('/proc/cpuinfo', 'AMD Ryzen 9 7945HX')
        before = self.tree()
        with self.assertRaisesRegex(ValueError, 'Untested AMD'):
            quiet.desired('amd')
        self.assertEqual(self.tree(), before)

    def test_missing_interface_in_second_domain_prevents_all_writes(self):
        self.domain(1)
        (self.root / 'sys/devices/system/cpu/cpufreq/policy1/boost').unlink()
        before = self.tree()
        with self.assertRaises(FileNotFoundError):
            quiet.desired('amd')
        self.assertEqual(self.tree(), before)

    def test_inspection_has_no_side_effects_and_bounds_mutations(self):
        sentinel = self.put('/sys/devices/system/cpu/cpufreq/policy0/scaling_max_freq', '5060976')
        self.put('/sys/class/hwmon/hwmon0/pwm1', '255')
        before = self.tree()
        writes = quiet.desired('amd')
        self.assertEqual(self.tree(), before)
        self.assertEqual({p.name for p, _, _ in writes}, {
            'scaling_governor', 'energy_performance_preference', 'scaling_min_freq', 'boost'
        })
        for path, value, current in writes:
            if value != current:
                path.write_text(value)
        self.assertEqual(sentinel.read_text(), '5060976')
        self.assertEqual((self.root / 'sys/class/hwmon/hwmon0/pwm1').read_text(), '255')
        self.assertTrue(all(value == current for _, value, current in quiet.desired('amd')))


if __name__ == '__main__':
    unittest.main()
