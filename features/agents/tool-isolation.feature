Feature: Codex shell commands have their own memory budget
  Scenario Outline: Enable shell isolation only where the worker has installed it
    When isolation arguments are selected for "<tool>" on "<platform>" with policy "<installed>"
    Then shell isolation is "<enabled>"

    Examples:
      | tool   | platform | installed | enabled |
      | codex  | linux    | yes       | yes     |
      | codex  | linux    | no        | no      |
      | codex  | darwin   | yes       | no      |
      | claude | linux    | yes       | no      |
