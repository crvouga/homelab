Feature: The manager runs on a host behind one interface, and comes back by itself
  How the manager is named, kept awake, supervised and brought back after a
  power cut is one interface with a macOS and a Linux implementation. macOS is
  the default and the reference. Every scenario here runs against both.

  Scenario Outline: The <host> manager supervises with <services> and hosts its services in <engine>
    Then the <host> manager supervises its services with "<services>"
    And the <host> manager hosts its services in "<engine>"
    And the <host> manager keeps its services' data under "<data>" in the home directory

    Examples:
      | host  | services | engine         | data                       |
      | macOS | launchd  | Docker Desktop | Library/Application Support |
      | Linux | systemd  | Docker Engine  | .local/share               |

  Scenario Outline: The <host> manager is the declared manager when its local host name is the manager's id
    Given the <host> manager's local host name is "manager-mac"
    When the identity of the <host> manager is measured against "manager-mac"
    Then the check's status is "pass"

    Examples:
      | host  |
      | macOS |
      | Linux |

  Scenario Outline: Another <host> machine is not the manager
    Given the <host> manager's local host name is "worker-one"
    When the identity of the <host> manager is measured against "manager-mac"
    Then the check's summary is "FLEET_NOT_MANAGER"

    Examples:
      | host  |
      | macOS |
      | Linux |

  Scenario Outline: A <host> manager that never sleeps passes its power policy
    Given the <host> manager meets its power policy
    When the power policy of the <host> manager is measured
    Then the check's status is "pass"

    Examples:
      | host  |
      | macOS |
      | Linux |

  Scenario Outline: A <host> manager that may sleep fails its power policy
    Given the <host> manager meets its power policy, except "<setting>"
    When the power policy of the <host> manager is measured
    Then the check's status is "fail"

    Examples:
      | host  | setting        |
      | macOS | autorestart    |
      | Linux | suspend.target |

  Rule: A manager comes back by itself after a power cut

    Scenario Outline: A <host> manager with everything in place passes manager:boot-recovery
      Given the <host> manager has everything that brings it back after a power cut
      When the boot recovery of the <host> manager is measured
      Then the check's status is "pass"

      Examples:
        | host  |
        | macOS |
        | Linux |

    Scenario Outline: A <host> manager without <missing> fails with a remedy
      Given the <host> manager has everything that brings it back after a power cut, except "<missing>"
      When the boot recovery of the <host> manager is measured
      Then the check's status is "fail"
      And the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE <missing>"
      And the check's remedy contains "<remedy>"

      Examples:
        | host  | missing          | remedy                       |
        | macOS | autorestart      | ansible/macos/manager-privilege.yml |
        | macOS | docker-autostart | Enable Start at Login in Docker Desktop Settings |
        | macOS | launch-agents    | dev.homelab.beszel-agent    |
        | Linux | linger           | loginctl linger is off       |
        | Linux | docker-autostart | Docker Engine does not start at boot |

    Scenario Outline: Docker Desktop settings that are <state> leave autostart unverified
      Given the macOS manager has everything that brings it back after a power cut
      And the Docker Desktop settings file is <state>
      When the boot recovery of the macOS manager is measured
      Then the check's status is "fail"
      And the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified"
      And the check's remedy contains "rerun converge from a signed-in session"
      And the check's remedy does not name "Docker Desktop does not start at login"
      And the serialized check excludes the manager's home path

      Examples:
        | state      |
        | unreadable |
        | missing    |

    Scenario: A scheduled process that cannot read Docker Desktop through either route fails with the recovery procedure
      Given the macOS manager has everything that brings it back after a power cut
      And the Docker Desktop settings file is unreadable
      And the environment sets "HOMELAB_TRIGGER" to "schedule"
      When the boot recovery of the macOS manager is measured
      Then the check's status is "fail"
      And the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified"
      And the check's remedy contains "Configure the read-only Docker settings shortcut"
      And the check's remedy contains "Run the installed LaunchAgent again"
      And the serialized check excludes the manager's home path

    Scenario Outline: A scheduled read of the selected Docker Desktop settings reports <outcome>
      Given the macOS manager has everything that brings it back after a power cut
      And the Docker Desktop settings file is unreadable
      And the environment sets "HOMELAB_TRIGGER" to "schedule"
      And the Docker settings shortcut <result> with '<output>'
      When the boot recovery of the macOS manager is measured
      Then the check's status is "<status>"
      And the check's summary is "<summary>"
      And the serialized check excludes "private-settings-value"

      Examples:
        | outcome         | result   | output                                                   | status | summary                    |
        | enabled         | succeeds | {"AutoStart":true,"Other":"private-settings-value"}      | pass   | The manager comes back by itself after a power cut or reboot. |
        | disabled        | succeeds | {"AutoStart":false}                                      | fail   | MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart           |
        | invalid type    | succeeds | {"AutoStart":"true"}                                     | fail   | MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified |
        | missing setting | succeeds | {}                                                       | fail   | MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified |
        | malformed       | succeeds | private-settings-value                                   | fail   | MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified |
        | failed read     | fails    | {"AutoStart":true}                                       | fail   | MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified |

    Scenario: homelab's own agent that opens Docker Desktop at login passes a scheduled run that cannot read Docker's settings
      Given the macOS manager has everything that brings it back after a power cut
      And the Docker Desktop settings file is unreadable
      And the environment sets "HOMELAB_TRIGGER" to "schedule"
      And homelab's LaunchAgent that opens Docker Desktop at login is loaded
      When the boot recovery of the macOS manager is measured
      Then the check's status is "pass"
      And the Docker settings shortcut was not run

    Scenario: A loaded agent under that label that opens something else does not count
      Given the macOS manager has everything that brings it back after a power cut
      And the Docker Desktop settings file is unreadable
      And the environment sets "HOMELAB_TRIGGER" to "schedule"
      And homelab's Docker Desktop LaunchAgent is loaded but opens "com.example.other"
      When the boot recovery of the macOS manager is measured
      Then the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified"
      And the check's remedy contains "Converge loads that agent"

    Scenario: A readable disabled setting takes precedence over the shortcut
      Given the macOS manager has everything that brings it back after a power cut, except "docker-autostart"
      And the environment sets "HOMELAB_TRIGGER" to "schedule"
      And the Docker settings shortcut succeeds with '{"AutoStart":true}'
      When the boot recovery of the macOS manager is measured
      Then the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart"
      And the Docker settings shortcut was not run

    Scenario: A missing settings file fails even when a shortcut can return an answer
      Given the macOS manager has everything that brings it back after a power cut
      And the Docker Desktop settings file is missing
      And the environment sets "HOMELAB_TRIGGER" to "schedule"
      And the Docker settings shortcut succeeds with '{"AutoStart":true}'
      When the boot recovery of the macOS manager is measured
      Then the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified"
      And the Docker settings shortcut was not run

    Scenario Outline: <state> settings leave Docker Desktop autostart unverified
      Given the macOS manager has everything that brings it back after a power cut
      And the Docker Desktop settings contain '<settings>'
      When the boot recovery of the macOS manager is measured
      Then the check's status is "fail"
      And the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE docker-autostart-unverified"
      And the check's remedy contains "confirm Start at Login in Settings"
      And the serialized check excludes "private-settings-value"

      Examples:
        | state        | settings                                 |
        | malformed    | private-settings-value                   |
        | missing key  | {"OtherSetting":"private-settings-value"} |
        | non-boolean  | {"AutoStart":"private-settings-value"}    |

    Scenario: A Mac laptop, which has no autorestart setting, passes on its battery
      Given the macOS manager has everything that brings it back after a power cut
      And the macOS manager is a laptop with no autorestart setting
      When the boot recovery of the macOS manager is measured
      Then the check's status is "pass"

    Scenario: A Mac with FileVault on warns that a power cut needs a person
      Given the macOS manager has everything that brings it back after a power cut, except "login"
      And FileVault is on on the macOS manager
      When the boot recovery of the macOS manager is measured
      Then the check's status is "warn"
      And the check's summary is "MANAGER_BOOT_RECOVERY_INCOMPLETE login"
      And the check's remedy contains "waits at the login window until a person signs in"

    Scenario: The manager policy declares autorestart and Docker Desktop at login, and the playbook applies both
      Then the manager's policy declares "autorestart" as "1"
      And the manager's playbook turns on the Docker Desktop setting the policy names
      And the manager's playbook loads the LaunchAgent the policy names, which opens Docker Desktop at login
