Feature: An idle worker reboots itself to finish its updates
  Updates install by themselves, and kernel and library updates apply after a
  reboot. A worker is cattle: nobody should have to reboot it. A reboot ends
  every running agent turn, so a worker reboots itself only while it is idle,
  and otherwise waits for the next look. These scenarios run the installed
  script on files of their own, with a stand-in for the reboot command.

  Background:
    Given the worker needs a reboot to finish an update
    And the worker has been up for 600 minutes

  Scenario: An idle worker with a reboot pending reboots
    Given T3 keeps its runs in a database
    And T3 recorded an agent turn that completed 120 minutes ago
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker reboots
    And the idle reboot says "rebooting"

  Scenario: A worker that never ran T3 has no turn to end
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker reboots

  Scenario: A worker running an agent turn waits
    Given T3 keeps its runs in a database
    And T3 recorded an agent turn that is still running 5 minutes ago
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "an agent turn is running"

  Scenario: A worker whose last agent turn ended a moment ago waits
    A person may be about to send the next message to that session.
    Given T3 keeps its runs in a database
    And T3 recorded an agent turn that completed 10 minutes ago
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "an agent turn was active 10 minutes ago"

  Scenario: A worker that cannot tell whether a turn runs counts as busy
    A reboot never ends a turn on a guess.
    Given T3's database holds no table of runs
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "T3 could not say whether an agent turn runs"

  Scenario: A worker that has only just started waits
    That is what keeps a worker that asks for a reboot again from rebooting in a loop.
    Given the worker has been up for 20 minutes
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "up 20 minutes, waiting for 60"

  Scenario: A worker in the middle of an upgrade waits
    An upgrade is never cut off.
    Given the package manager is busy
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "the package manager is busy"

  Scenario: A worker running a fleet operation waits
    A converge or pull reconciliation is never cut off by an idle reboot.
    Given a fleet operation holds its lock
    When the idle reboot runs, wanting 60 minutes of uptime and 30 minutes without an agent turn
    Then the worker is not rebooted
    And the idle reboot says "a fleet operation is running"
