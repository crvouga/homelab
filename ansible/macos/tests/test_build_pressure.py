"""Only simulator descendants and Xcode build services are put in the background."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('pressure', Path(__file__).parents[1] / 'build-pressure.py')
PRESSURE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PRESSURE)
POLICY = json.loads((Path(__file__).parents[1] / 'policy.json').read_text())['buildPressure']


class Result:
    def __init__(self, code=0, out='', err=''):
        self.returncode, self.stdout, self.stderr = code, out, err


class System:
    """ps and the two controls, answered from memory."""

    def __init__(self, rows, answers=None):
        self.rows = rows
        self.answers = answers or {}
        self.commands = []

    def __call__(self, command, **_options):
        self.commands.append(command)
        if command[0] == '/bin/ps':
            return Result(out='\n'.join('%d %d %d %s' % row for row in self.rows))
        answer = self.answers.get(command[0])
        if isinstance(answer, Exception):
            raise answer
        return answer or Result()

    def changed(self):
        return sorted(int(c[-1]) for c in self.commands if c[0] == '/usr/sbin/taskpolicy')


HOST = [(1, 0, 0, '/sbin/launchd'),
        (200, 1, 0, '/usr/libexec/mediaanalysisd'),
        (300, 1, 0, '/Applications/Safari.app/Contents/MacOS/Safari'),
        (400, 1, 0, '/Library/Developer/CoreSimulator/launchd_sim'),
        (500, 1, 0, '/usr/bin/xcodebuild')]


class BuildPressure(unittest.TestCase):
    def test_policy_names_only_simulator_helpers_and_build_services(self):
        self.assertEqual({rule['parent'] for rule in POLICY['background']}, {'launchd_sim', 'xcodebuild'})

    def test_simulator_media_analysis_is_backgrounded_but_the_host_daemon_is_not(self):
        system = System(HOST + [(410, 400, 0, '/runtime/usr/libexec/mediaanalysisd'),
                                (411, 400, 0, '/runtime/PosterBoard'),
                                (412, 400, 0, '/runtime/Safari')])
        report = PRESSURE.run_pass(POLICY, system, own_pid=9999)
        self.assertEqual(system.changed(), [410, 411])
        self.assertEqual((report['matched'], report['adjusted']), (2, 2))

    def test_xcode_build_services_of_xcodebuild_are_backgrounded(self):
        system = System(HOST + [(510, 500, 0, '/Xcode/SWBBuildService'),
                                (520, 1, 0, '/Xcode/SWBBuildService')])
        PRESSURE.run_pass(POLICY, system, own_pid=9999)
        self.assertEqual(system.changed(), [510])

    def test_a_replacement_process_is_found_on_the_next_pass(self):
        first = System(HOST + [(410, 400, 0, 'mediaanalysisd')])
        PRESSURE.run_pass(POLICY, first, own_pid=9999)
        second = System(HOST + [(777, 400, 0, 'mediaanalysisd')])
        PRESSURE.run_pass(POLICY, second, own_pid=9999)
        self.assertEqual((first.changed(), second.changed()), ([410], [777]))

    def test_a_process_already_in_the_background_is_left_alone(self):
        system = System(HOST + [(410, 400, POLICY['niceCeiling'], 'mediaanalysisd')])
        report = PRESSURE.run_pass(POLICY, system, own_pid=9999)
        self.assertEqual((system.changed(), report['alreadyBackground']), ([], 1))

    def test_priority_is_lowered_by_a_step_and_never_past_the_ceiling(self):
        system = System(HOST + [(410, 400, 0, 'mediaanalysisd'), (411, 400, POLICY['niceCeiling'] - 1, 'mediaanalysisd')])
        PRESSURE.run_pass(POLICY, system, own_pid=9999)
        priorities = {int(c[-1]): int(c[1]) for c in system.commands if c[0] == '/usr/bin/renice'}
        self.assertEqual(priorities, {410: min(POLICY['niceStep'], POLICY['niceCeiling']), 411: POLICY['niceCeiling']})

    def test_an_unsupported_control_is_reported_not_hidden(self):
        system = System(HOST + [(410, 400, 0, 'mediaanalysisd')],
                        {'/usr/sbin/taskpolicy': FileNotFoundError()})
        report = PRESSURE.run_pass(POLICY, system, own_pid=9999)
        self.assertEqual(report['controls'], {'taskpolicy': 'unsupported', 'renice': 'ok'})
        self.assertEqual(report['failed'], 1)

    def test_a_process_that_ends_first_is_not_a_failure(self):
        system = System(HOST + [(410, 400, 0, 'mediaanalysisd')],
                        {'/usr/sbin/taskpolicy': Result(1, '', 'taskpolicy: No such process')})
        report = PRESSURE.run_pass(POLICY, system, own_pid=9999)
        self.assertEqual((report['failed'], report['controls']['taskpolicy']), (0, 'ok'))

    def test_the_report_is_written_atomically_where_check_reads_it(self):
        with tempfile.TemporaryDirectory() as home:
            path = str(Path(home) / 'Library/Caches/homelab/build-pressure.json')
            PRESSURE.write_report(path, {'version': 1, 'matched': 0})
            self.assertEqual(json.loads(Path(path).read_text()), {'version': 1, 'matched': 0})
            self.assertEqual([p.name for p in Path(path).parent.iterdir()], ['build-pressure.json'])


if __name__ == '__main__':
    unittest.main()
