Feature: The worker reports T3 watchdog instability to system monitoring

  Scenario Outline: The monitored service fails for flapping or slow T3
    When the stability service reads <restarts> recent unresponsive restarts, 2 older unresponsive restarts, 4 recent planned restarts and <slow> slow probes out of 60
    Then the stability measurement exits with status <status>
    And the stability measurement reports "<restarts> unresponsive restarts, <slow> slow probes out of 60"

    Examples:
      | restarts | slow | status |
      | 3        | 3    | 0      |
      | 4        | 0    | 1      |
      | 0        | 4    | 1      |
