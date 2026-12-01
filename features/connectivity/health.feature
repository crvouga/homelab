Feature: The manager continuously measures unattended SSH separately from reachability
  Native SSH fleets use these read-only checks on health and after every
  converge, including scheduled runs. Failures stay unhealthy for alerting.
  Converge owns local service recovery. Trust and cloud grants retain their owners.

  Background:
    Given native SSH is declared for the example fleet
    And the connectivity command containing "tailscale status --json" answers:
      """
      {"BackendState":"Running","Health":[],"Self":{"ID":"n-manager","DNSName":"manager-mac-1.tail0a1b2c.ts.net.","TailscaleIPs":["100.64.0.1"]},"Peer":{"worker":{"ID":"n-worker","DNSName":"worker-one.tail0a1b2c.ts.net.","TailscaleIPs":["100.64.0.2"]}}}
      """
    And the connectivity command containing "-G worker-one" answers:
      """
      hostname worker-one.tail0a1b2c.ts.net
      user dev
      port 22
      proxyjump none
      proxycommand none
      """
    And the connectivity command containing "sudo -n tailscale debug prefs" answers:
      """
      {"RunSSH":true}
      """
    And the connectivity command containing "tailscale debug netmap" answers:
      """
      {"SSHPolicy":{"rules":[{"principals":[{"any":true}],"sshUsers":{"dev":"="},"action":{"accept":true,"allowLocalPortForwarding":true}}]}}
      """
    And the connectivity command containing "-W 127.0.0.1:3773" answers:
      """
      HTTP/1.0 401 Unauthorized

      """

  Scenario: A declared route has independent client, configuration, service, policy and forwarding evidence
    When the manager verifies connectivity to "worker-one"
    Then the connectivity checks are:
      | id                | status |
      | ssh:client        | pass   |
      | ssh:configuration | pass   |
      | ssh:service       | pass   |
      | ssh:policy        | pass   |
      | ssh:policy-return | pass   |
      | ssh:forwarding    | pass   |
    And every connectivity subprocess has a deadline of at most 15000 milliseconds
    And connectivity makes no changes to a machine

  Scenario: A worker checking itself cannot establish client connectivity
    Given the connectivity command containing "tailscale status --json" answers:
      """
      {"BackendState":"Running","Self":{"ID":"n-worker","DNSName":"worker-one.tail0a1b2c.ts.net.","TailscaleIPs":["100.64.0.2"]}}
      """
    When the manager verifies connectivity to "worker-one"
    Then the connectivity checks are:
      | id         | status |
      | ssh:client | fail   |

  Scenario: Revoked identity is unhealthy even when the daemon responds
    Given the connectivity command containing "tailscale status --json" answers:
      """
      {"BackendState":"NeedsLogin","AuthURL":"https://example.com/PRIVATE_SENTINEL"}
      """
    When the manager verifies connectivity to "worker-one"
    Then connectivity check "ssh:client" is "fail"
    And the connectivity report excludes "PRIVATE_SENTINEL"

  Scenario: Service drift after restart or reboot requires convergence
    Given the connectivity command containing "sudo -n tailscale debug prefs" answers:
      """
      {"RunSSH":false}
      """
    When the manager verifies connectivity to "worker-one"
    Then connectivity check "ssh:service" is "fail"
    And connectivity makes no changes to a machine

  Scenario: Alias drift cannot be certified using a different route
    Given the connectivity command containing "-G worker-one" answers:
      """
      hostname worker-one.tail0a1b2c.ts.net
      user unexpected
      port 2222
      """
    When the manager verifies connectivity to "worker-one"
    Then connectivity check "ssh:configuration" is "fail"

  Scenario: Lost connectivity is a failed verification with no raw network output
    Given the connectivity command containing "sudo -n tailscale debug netmap" fails with "Connection refused PRIVATE_SENTINEL"
    And the connectivity command containing "-W 127.0.0.1:3773" fails with "Connection refused PRIVATE_SENTINEL"
    When the manager verifies connectivity to "worker-one"
    Then connectivity check "ssh:policy" is "fail"
    And connectivity check "ssh:forwarding" is "fail"
    And connectivity check "ssh:network" is "fail"
    And the connectivity report excludes "PRIVATE_SENTINEL"

  Scenario: Denied credentials do not become success or a browser prompt
    Given the connectivity command containing "sudo -n tailscale debug prefs" fails with "Permission denied PRIVATE_SENTINEL"
    And the connectivity command containing "-W 127.0.0.1:3773" fails with "Permission denied PRIVATE_SENTINEL"
    When the manager verifies connectivity to "worker-one"
    Then connectivity check "ssh:service" is "fail"
    And connectivity check "ssh:forwarding" is "fail"
    And connectivity check "ssh:auth" is "fail"
    And the connectivity report excludes "PRIVATE_SENTINEL"

  Scenario: Repeated verification is idempotent and retains strict host trust
    When the manager verifies connectivity to "worker-one" twice
    Then connectivity check "ssh:policy" is "pass"
    And connectivity makes no changes to a machine
    And every SSH connectivity probe requires strict trust and a fresh unattended session

  Scenario: A successful adoption does not suppress a durable policy failure on scheduled convergence
    Given the connectivity command containing "sudo -n tailscale debug netmap" answers:
      """
      {"SSHPolicy":{"rules":[{"principals":[{"any":true}],"sshUsers":{"dev":"="},"action":{"holdAndDelegate":"https://example.com/PRIVATE_SENTINEL"}}]}}
      """
    When the worker "worker-one" converges twice to revision "0123456789abcdef0123456789abcdef01234567"
    Then connectivity check "tailscale:native-ssh" is "pass"
    And connectivity check "ssh:policy" is "fail"
    And the connectivity report excludes "PRIVATE_SENTINEL"

  Scenario: An expired manager identity is unhealthy before probing any worker
    Given the connectivity command containing "tailscale status --json" answers:
      """
      {"BackendState":"Running","Self":{"ID":"n-manager","DNSName":"manager-mac-1.tail0a1b2c.ts.net.","TailscaleIPs":["100.64.0.1"],"KeyExpiry":"2000-01-01T00:00:00Z"}}
      """
    When the manager verifies connectivity to "worker-one"
    Then connectivity check "ssh:client" is "fail"


  Scenario: Missing policy inspection privileges cannot be treated as durable access
    Given the connectivity command containing "sudo -n tailscale debug netmap" fails with "sudo: a password is required PRIVATE_SENTINEL"
    When the manager verifies connectivity to "worker-one"
    Then connectivity check "ssh:policy" is "fail"
    And connectivity check "ssh:forwarding" is "pass"
    And the connectivity report excludes "PRIVATE_SENTINEL"
