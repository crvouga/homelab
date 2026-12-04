"""Exercise the worker-side route decision without contacting a network."""

from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import unittest
from unittest.mock import call, patch

source = Path(__file__).resolve().parents[3] / "src" / "worker-uplink.py"
spec = spec_from_file_location("worker_uplink", source)
probe = module_from_spec(spec)
spec.loader.exec_module(probe)


class WorkerUplinkTest(unittest.TestCase):
    def test_blackholed_policy_route_has_a_working_alternative(self):
        defaults = [
            {"dev": "wlan0", "gateway": "192.0.2.2", "metric": 600},
            {"dev": "eno1", "gateway": "192.0.2.1", "metric": 100},
        ]
        chosen = [{"dev": "eno1", "gateway": "192.0.2.1", "table": 42}]
        with patch.object(probe, "routes", side_effect=[chosen, defaults]) as routes:
            with patch.object(probe, "reachable", side_effect=[False, True]) as https:
                self.assertEqual(probe.family_result("-4", "1.1.1.1"),
                                 "fail eno1 100 wlan0 600")
        self.assertEqual(routes.call_args_list, [call("-4", "get", "1.1.1.1"),
                                                  call("-4", "show", "table", "42", "default")])
        self.assertEqual(https.call_args_list, [call("https://1.1.1.1/"),
                                                 call("https://1.1.1.1/", "wlan0")])

    def test_healthy_ipv6_needs_no_alternate(self):
        with patch.object(probe, "routes", return_value=[{"dev": "eno1"}]):
            with patch.object(probe, "reachable", return_value=True) as https:
                self.assertEqual(probe.family_result("-6", "2001:db8::1"), "pass")
                https.assert_called_once_with("https://[2001:db8::1]/")
