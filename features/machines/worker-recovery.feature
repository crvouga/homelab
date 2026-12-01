Feature: A worker's T3 recovery watchdog outlives the revision it came from
  A synced revision is pruned two syncs later. The recovery unit therefore
  runs a copy of its script that the role installs outside every revision,
  never a file inside one.

  Scenario: The recovery unit runs the installed copy
    When the recovery unit the role declares is read
    Then the recovery unit starts "/bin/sh /usr/local/lib/personal-fleet/t3-health.sh"

  Scenario: After its revision is pruned the recovery unit still runs
    Given a revision installed the recovery watchdog as the role declares it
    And that revision has been pruned
    When the recovery unit runs
    Then the recovery unit succeeds

  Scenario: The recovery unit hands the watchdog the deadline of the policy
    How long a restart is deferred while agent turns run is declared once,
    in the Ubuntu policy; the script holds no number of its own.
    When the recovery unit the role declares is read
    Then the recovery unit sets "T3_RESTART_MAX_DEFERRAL_HOURS" to the policy's "t3RestartMaxDeferralHours"
    And the Ubuntu policy sets "t3RestartMaxDeferralHours" to 24

  Rule: A restart of a hung T3 takes seconds
    A server that hangs does not stop when asked. Without a timeout of its
    own, systemd waits its default 90 seconds before it kills it, and every
    restart of a hung T3 costs that long.

    Scenario: Both T3 units are killed soon after they are asked to stop
      Then the units of the desktop app and of the headless server set "TimeoutStopSec" to the policy's "t3Service.stopTimeoutSeconds"
      And the units of the desktop app and of the headless server set "TimeoutAbortSec" to the policy's "t3Service.stopTimeoutSeconds"
      And the units of the desktop app and of the headless server kill what does not stop

    Scenario: The watchdog's own timeout outlasts a restart
      Then the policy allows a stop of 20 seconds and gives the recovery unit 180 seconds
      And the recovery unit allows the time of the policy's "t3Service.watchdogTimeoutSeconds"
