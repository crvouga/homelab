Feature: Retire the replaced manager monitoring job without a full convergence
  Scenario Outline: Preview or apply only the monitoring migration
    Given the command "…ansible-playbook …" succeeds
    When legacy monitoring retirement is requested with preview "<preview>"
    Then only the monitoring migration playbook runs with preview "<preview>"
    And the check passes

    Examples:
      | preview |
      | yes     |
      | no      |

  Scenario: A failed migration does not claim retirement
    Given the command "…ansible-playbook …" fails
    When legacy monitoring retirement is requested with preview "no"
    Then the check fails

  @ansible @slow
  Scenario Outline: The replacement must stay running while its predecessor is retired
    Given a legacy monitoring fixture whose replacement is "<replacement>"
    When the monitoring migration play runs in mode "<mode>"
    Then the monitoring migration "<outcome>" and leaves the legacy job "<legacy>"

    Examples:
      | replacement | mode    | outcome | legacy |
      | running     | preview | passes  | loaded |
      | running     | apply   | passes  | absent |
      | missing     | apply   | fails   | loaded |
      | waiting     | apply   | fails   | loaded |
      | changes     | apply   | fails   | absent |
