Feature: Each machine's T3 is held to the background activity profile the fleet declares
  How much T3 does in the background is a profile of its own settings. A
  person can change it, an upgrade can reset it and a machine enrolled later
  starts at T3's default, so a fleet that wants one declares it in fleet.json
  and converge and check hold every machine to it. A machine with nothing
  declared keeps what it has. T3 is read and set through its own settings
  interface, naming the profile only, so running threads and every other
  preference are left alone.

  Rule: The profile is declared for the manager and for the workers, and a worker may name its own

    Scenario Outline: <machine> is held to <profile>
      Given the fleet declares these T3 settings:
        """
        {"backgroundActivity": {"manager": "performance", "workers": "battery-saver"}}
        """
      And the worker "worker-two" declares the background activity profile "balanced"
      When the declared background activity profile of "<machine>" is read
      Then the declared profile is <profile>

      Examples:
        | machine     | profile       |
        | manager-mac | performance   |
        | worker-one  | battery-saver |
        | worker-two  | balanced      |

    Scenario: A machine with nothing declared keeps its profile
      When the declared background activity profile of "worker-one" is read
      Then no profile is declared

    Scenario Outline: A profile that is not a preset is refused
      T3's `custom` profile is a person's own mix of intervals: the fleet
      cannot hold a machine to it.
      When the fleet configuration is read with these T3 settings:
        """
        {"backgroundActivity": {"workers": "<profile>"}}
        """
      Then the fleet configuration is refused with "a background activity profile is one of"

      Examples:
        | profile |
        | custom  |
        | eco     |

  Rule: A machine is measured against its declaration and set only when it differs

    Scenario: A machine that already has the profile passes and nothing is written
      Given the T3 on this machine reports the background activity profile "battery-saver"
      When converge holds this machine to "battery-saver"
      Then the check "t3:background-activity" passes
      And the summary of the check is "T3 background activity is battery-saver."
      And T3 was asked for no change

    Scenario: A dry run reports drift and changes nothing
      Given the T3 on this machine reports the background activity profile "balanced"
      When the profile "battery-saver" is measured without applying it
      Then the check "t3:background-activity" fails
      And the summary of the check is "T3_BACKGROUND_ACTIVITY_DRIFT"
      And the remedy of the check contains "T3 background activity is balanced; fleet.json declares battery-saver"
      And T3 was asked for no change

    Scenario: Converge sets the profile and changes no other preference
      Given the T3 on this machine reports the background activity profile "balanced"
      When converge holds this machine to "battery-saver"
      Then the check "t3:background-activity" passes
      And the summary of the check is "T3 background activity set to battery-saver (was balanced)."
      And T3 was asked for this change only:
        """
        {"backgroundActivity":{"schemaVersion":1,"profile":"battery-saver"}}
        """
      And the session that made it could change settings and nothing else but read

    Scenario: Converge twice makes the one change
      Given the T3 on this machine reports the background activity profile "balanced"
      When converge holds this machine to "battery-saver" twice
      Then T3 was asked for 1 change

    Scenario: An upgrade that reset the profile is found by check
      Given the T3 on this machine reports the background activity profile "balanced"
      When the profile "battery-saver" is measured without applying it
      Then the check "t3:background-activity" fails

    Scenario: A custom mix is replaced by the declared preset
      Given the T3 on this machine reports the background activity profile "custom"
      When converge holds this machine to "performance"
      Then the summary of the check is "T3 background activity set to performance (was custom)."

  Rule: What cannot be measured or set is said, not guessed

    Scenario: A T3 without the setting is named as unsupported
      Given the T3 on this machine reports no background activity setting
      When converge holds this machine to "battery-saver"
      Then the check "t3:background-activity" fails
      And the summary of the check is "T3_BACKGROUND_ACTIVITY_UNSUPPORTED"
      And the remedy of the check contains "Update the T3 pin"
      And T3 was asked for no change

    Scenario: A T3 that does not answer cannot be measured
      Given the T3 on this machine does not answer
      When converge holds this machine to "battery-saver"
      Then the summary of the check is "T3_BACKGROUND_ACTIVITY_UNREADABLE"

    Scenario: A T3 that keeps the old profile after the change is reported
      Given the T3 on this machine reports the background activity profile "balanced"
      And the T3 on this machine ignores the change
      When converge holds this machine to "battery-saver"
      Then the summary of the check is "T3_BACKGROUND_ACTIVITY_NOT_APPLIED"
