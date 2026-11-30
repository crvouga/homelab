Feature: Unattended SSH is a durable policy dependency
  A successful login may be a temporary browser approval. Only the effective
  destination policy can establish access after that approval expires.
  Cloud policy remains with the consumer infrastructure owner.

  Background:
    Given the source node "n-manager" has address "100.64.0.1"

  Scenario Outline: A cached or expired approval cannot hide an interactive check rule
    Given the destination effective SSH policy is:
      """
      {"SSHPolicy":{"rules":[
        {"ruleExpires":"<expires>","principals":[{"node":"n-manager"}],"sshUsers":{"dev":"="},"action":{"accept":true,"allowLocalPortForwarding":true}},
        {"principals":[{"node":"n-manager"}],"sshUsers":{"dev":"="},"action":{"holdAndDelegate":"https://example.com/PRIVATE_SENTINEL"}}
      ]}}
      """
    When durable unattended SSH to account "dev" is checked
    Then the connectivity checks are:
      | id         | status |
      | ssh:policy | fail   |
    And the connectivity summary is "TAILSCALE_INTERACTIVE_AUTHORIZATION_REQUIRED"
    And the connectivity report excludes "PRIVATE_SENTINEL"

    Examples:
      | expires                  |
      | 2099-01-01T00:00:00Z      |
      | 2000-01-01T00:00:00Z      |

  Scenario Outline: The permanent grant must match the source and destination account
    Given the destination effective SSH policy is:
      """
      {"SSHPolicy":{"rules":[{"principals":[{"nodeIP":"<ip>"}],"sshUsers":{"<account>":"="},"action":{"accept":true,"allowLocalPortForwarding":true}}]}}
      """
    When durable unattended SSH to account "dev" is checked
    Then the connectivity checks are:
      | id         | status   |
      | ssh:policy | <status> |

    Examples:
      | ip          | account | status |
      | 100.64.0.1  | dev     | pass   |
      | 100.64.0.2  | dev     | fail   |
      | 100.64.0.1  | other   | fail   |

  Scenario Outline: Denied forwarding and rejected or missing policy remain unhealthy
    Given the destination effective SSH policy is:
      """
      <map>
      """
    When durable unattended SSH to account "dev" is checked
    Then the connectivity checks are:
      | id         | status |
      | ssh:policy | fail   |
    And the connectivity summary is "<summary>"

    Examples:
      | map                                                                                                                                                   | summary                      |
      | {}                                                                                                                                                    | SSH_POLICY_UNVERIFIED        |
      | {"SSHPolicy":{"rules":[]}}                                                                                                                            | SSH_POLICY_DENIED            |
      | {"SSHPolicy":{"rules":[{"principals":[{"any":true}],"sshUsers":{"dev":"="},"action":{"accept":true}}]}}                                                   | SSH_POLICY_FORWARDING_DENIED |
      | {"SSHPolicy":{"rules":[{"principals":[{"any":true}],"action":{"reject":true}},{"principals":[{"any":true}],"sshUsers":{"dev":"="},"action":{"accept":true}}]}} | SSH_POLICY_DENIED            |
