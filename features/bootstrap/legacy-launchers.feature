Feature: Converge retires launchers installed by an earlier release

  @ansible @slow
  Scenario Outline: Only the fleet launcher link is removed
    Given the old launcher path is <entry>
    When worker launcher cleanup runs twice
    Then the old launcher path remains <result>

    Examples:
      | entry                             | result                            |
      | missing                           | missing                           |
      | a symlink to "current/agents/bin" | missing                           |
      | a symlink to "my-launchers"       | a symlink to "my-launchers"       |
      | a file containing "my wrapper"   | a file containing "my wrapper"   |
