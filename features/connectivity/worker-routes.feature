Feature: Worker route readiness is measured independently
  Background:
    Given the connectivity command containing "python3 - worker-uplink" answers:
      """
      pass
      """
    And the connectivity command containing "getent ahosts registry.npmjs.org" answers:
      """
      resolved
      """
    And the connectivity command containing "tailscale ping --c=1 --timeout=5s 100.64.0.2" answers:
      """
      pong from worker-one (100.64.0.2) via DERP in 12ms
      """
    And the connectivity command containing "https://worker-one.tail0a1b2c.ts.net/.well-known/t3/environment" answers:
      """
      {"environmentId":"env-one","serverVersion":"example"}
      200
      """

  Scenario: A tailnet pong and both T3 responses can coexist with an SSH command timeout
    Given worker "worker-one" declares the managed Connect origin "https://connect.example.com"
    And the connectivity command containing "homelab-ssh-ready" times out
    And the connectivity command containing "https://connect.example.com/.well-known/t3/environment" answers:
      """
      {"environmentId":"env-one","serverVersion":"example"}
      200
      """
    When the manager measures routes to "worker-one" with enrolled environment "env-one" and tailnet IP "100.64.0.2"
    Then worker route readiness is "degraded"
    And the worker route evidence is:
      | id                    | status | result  | measured |
      | tailscale:reachability | pass   | pass    | true     |
      | ssh:command-readiness  | fail   | timeout | true     |
      | t3:private-https        | pass   | pass    | true     |
      | t3:connect-https        | pass   | pass    | true     |
      | worker:outbound-route   | pass     | pass        | true     |
      | worker:outbound-dns     | pass     | pass        | true     |
    And every connectivity subprocess has a deadline of at most 10000 milliseconds
    And every SSH connectivity probe requires strict trust and a fresh unattended session
    And the connectivity report excludes "private diagnostic detail"

  Scenario Outline: The managed Connect result does not change a successful private route
    Given worker "worker-one" declares the managed Connect origin "https://connect.example.com"
    And the connectivity command containing "homelab-ssh-ready" answers:
      """
      homelab-ssh-ready
      """
    And the connectivity command containing "https://connect.example.com/.well-known/t3/environment" answers:
      """
      <body>
      <http>
      """
    When the manager measures routes to "worker-one" with enrolled environment "env-one" and tailnet IP "100.64.0.2"
    Then worker route readiness is "degraded"
    And the worker route evidence is:
      | id                     | status   | result   | measured |
      | tailscale:reachability | pass     | pass     | true     |
      | ssh:command-readiness  | pass     | pass     | true     |
      | t3:private-https        | pass     | pass     | true     |
      | t3:connect-https        | <status> | <result> | true     |
      | worker:outbound-route   | pass     | pass        | true     |
      | worker:outbound-dns     | pass     | pass        | true     |
    And the connectivity report excludes "private diagnostic detail"

    Examples:
      | body                                                        | http | status | result      |
      | private diagnostic detail                                   | 502  | fail   | fail        |
      | private diagnostic detail                                   | 401  | skip   | unavailable |
      | {"environmentId":"other-worker","serverVersion":"example"}  | 200  | fail   | fail        |

  Scenario: A missing managed Connect origin is explicitly unavailable
    Given the connectivity command containing "homelab-ssh-ready" answers:
      """
      homelab-ssh-ready
      """
    When the manager measures routes to "worker-one" with enrolled environment "env-one" and tailnet IP "100.64.0.2"
    Then worker route readiness is "degraded"
    And the worker route evidence is:
      | id                     | status | result      | measured |
      | tailscale:reachability | pass   | pass        | true     |
      | ssh:command-readiness  | pass   | pass        | true     |
      | t3:private-https        | pass   | pass        | true     |
      | t3:connect-https        | skip   | unavailable | false    |
      | worker:outbound-route   | pass     | pass        | true     |
      | worker:outbound-dns     | pass     | pass        | true     |

  Scenario: A worker reaches the tailnet while its preferred internet uplink and DNS are down
    Given the connectivity command containing "homelab-ssh-ready" answers:
      """
      homelab-ssh-ready
      """
    And the connectivity command containing "python3 - worker-uplink" answers:
      """
      fail eno1 100 wlan0 600
      """
    And the connectivity command containing "getent ahosts registry.npmjs.org" answers:
      """
      unresolved
      """
    When the manager measures routes to "worker-one" with enrolled environment "env-one" and tailnet IP "100.64.0.2"
    Then connectivity check "worker:outbound-dns" is "warn"
    And connectivity check "worker:outbound-route" is "warn"
    And the summary for connectivity check "worker:outbound-route" includes "succeeded over wlan0 (metric 600)"
    And the remedy for connectivity check "worker:outbound-route" includes "eno1 (metric 100)"
    And worker route readiness is "degraded"
