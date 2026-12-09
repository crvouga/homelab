@fresh-box @slow
Feature: A fresh Ubuntu machine becomes a worker over SSH
  A machine needs nothing beforehand but an SSH server, an account that can
  use sudo and the manager's key. converge brings everything else: the
  commit, the operating system packages, the pinned toolchain and the fleet
  configuration. This runs the production bootstrap over a real SSH
  connection against a disposable machine, and only when
  HOMELAB_TEST_FRESH_BOX is set, because it downloads the worker toolchain.

  The machine runs the Ubuntu release under test:
  HOMELAB_TEST_FRESH_BOX_RELEASE, or else the newest release the Ubuntu
  policy accepts. CI runs these scenarios once for every accepted release,
  so each passes the same scenarios.

  Background:
    Given a fresh machine of the Ubuntu release under test, with an SSH server and an account that can use sudo
    And the manager reaches it over SSH with its own key and the machine's verified host key

  Scenario: The machine starts with none of the tools homelab needs
    Then the machine had none of these commands when it was created:
      | git              |
      | curl             |
      | python3          |
      | ansible-playbook |
      | mise             |
      | bun              |
      | node             |

  Scenario: The first converge bootstraps the machine
    The example configuration adds the "go" tool profile to every worker, so
    a profile beyond the base tools is installed here too.
    When the manager bootstraps the machine at the commit under test
    Then the bootstrap reaches node convergence
    And the machine holds the commit under test, checked out without its history
    And the machine holds the fleet configuration, without the bucket it names
    And the machine holds the record of that copy beside it
    And the machine runs the mise release mise.toml pins
    And the homelab launcher is installed on the machine
    And these tools run on the machine at the version mise.toml pins:
      | tool   | command          |
      | bun    | bun --version    |
      | node   | node --version   |
      | python | python3 -V       |
      | uv     | uv --version     |
      | gh     | gh --version     |
      | jq     | jq --version     |
      | vault  | vault version    |
      | tmux   | tmux -V          |
      | go     | go version       |
    And these packages are installed at the version the Ubuntu policy pins for the release or newer:
      | git             |
      | curl            |
      | ca-certificates |
      | unzip           |
      | xz-utils        |
      | build-essential |
      | python3         |
      | ansible-core    |
    And the machine reports these checks as passed:
      | workstation:configuration |
      | worker:ubuntu             |
      | worker:sudo               |
    # The bootstrap installs its prerequisites from the live archive, so an
    # Ubuntu update published since the weekly snapshot advance leaves the
    # package newer than its pin, which is a warning, not a failure.
    And the machine reports these packages at their pin, or newer than it:
      | worker:package:ansible-core |

  Scenario: An agent's new worktree needs no trust
    Given the manager has bootstrapped the machine
    When an agent creates a worktree with its own mise.toml on the machine
    Then the pinned tools resolve there without anyone trusting it

  Scenario: Bootstrapping the machine again is quick and transfers nothing
    Given the manager has bootstrapped the machine
    And the installed files of "bun", "node" and "gh" have been measured
    When the manager bootstraps the machine again
    Then the bootstrap reaches node convergence
    And the commit was not sent again
    And those installed tool files are unchanged
    And it took less than 120 seconds

  Rule: What homelab installs takes no more disk than the Ubuntu policy budgets
    The minimum worker size rests on these budgets (sizing.footprintMiB in
    ansible/ubuntu/policy.json), so they are measured on a converged machine,
    not estimated. Each measurement is printed for the worker contract.

    Scenario: The base tools and the fleet's checkouts fit their budgets
      Given the manager has bootstrapped the machine
      When the disk homelab uses on the machine is measured
      Then the base tools and the "go" profile take at most the budget of "baseTools" plus the "go" profile
      And the fleet's checkouts take at most the budget of "checkouts"

    Scenario Outline: The "<profile>" tool profile fits its budget
      Given the manager has bootstrapped the machine
      When the tools of the "<profile>" profile are installed on the machine
      Then they take at most the budget of the "<profile>" profile

      Examples:
        | profile |
        | web     |
        | rust    |
        | jvm     |
