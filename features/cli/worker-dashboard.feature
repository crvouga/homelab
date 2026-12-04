Feature: A private worker monitoring snapshot on the manager

  Background:
    Given a workspace with its dependency files and no roster
    And these workers are registered:
      | id         | ssh        | workspace           |
      | worker-one | worker-one | /home/dev/workspace |
      | worker-two | worker-two | /home/dev/workspace |

  Scenario: The dashboard displays the numeric restart count alongside current measurements
    Given the monitoring probe of "worker-one" reports:
      """
      load=1.25
      memfree=60
      cpupressure=0.5
      """
    And the watchdog of "worker-one" reports these decisions:
      | seconds ago | event     | cause        |
      | 600         | restarted | unresponsive |
      | 540         | restarted | unresponsive |
      | 480         | restarted | unresponsive |
      | 420         | restarted | unresponsive |
      | 86401       | restarted | unresponsive |
      | 60          | restarted | release      |
      | 50          | probe     |              |
    When the operator runs "homelab check --dashboard"
    Then it exits with 0
    And the HTML dashboard shows:
      | worker     | status      | CPU load    | memory      | PSI         | restarts    |
      | worker-one | Degraded    | 1.25        | 60%         | 0.5%        | 4           |
      | worker-two | Unavailable | Unavailable | Unavailable | Unavailable | Unavailable |
    And only these programs were run:
      | ssh |

  Scenario: A measured zero differs from a missing metric, and parked workers are left alone
    Given the fleet state records "worker-two" as parked at "2026-01-01T00:00:00Z"
    And the monitoring probe of "worker-one" reports:
      """
      load=0
      memfree=80
      """
    And the watchdog of "worker-one" reports these decisions:
      | seconds ago | event | cause |
      | 20          | probe |       |
    When the operator runs "homelab check --dashboard"
    Then the HTML dashboard shows:
      | worker     | status  | CPU load    | memory      | PSI         | restarts    |
      | worker-one | Reached | 0           | 80%         | Unavailable | 0           |
      | worker-two | Parked  | Unavailable | Unavailable | Unavailable | Unavailable |
    And the dashboard did not contact "worker-two"

  Scenario: A missing watchdog log leaves the resource measurements visible
    Given the monitoring probe of "worker-one" reports:
      """
      load=0.5
      memfree=80
      cpupressure=0
      """
    When the operator runs "homelab check --dashboard --node worker-one"
    Then the HTML dashboard shows:
      | worker     | status  | CPU load | memory | PSI | restarts    |
      | worker-one | Reached | 0.5      | 80%    | 0%  | Unavailable |
