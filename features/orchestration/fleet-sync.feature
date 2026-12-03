Feature: converge converges every worker on one approved revision
  One run of converge uses one revision. The manager first inspects every
  worker the fleet configuration names, then deploys to those it may. A worker
  it cannot reach, or whose device changed, stays in the report: nothing is
  left out silently, and a computer that is merely on the tailnet is never
  deployed to.

  Background:
    Given a fleet configuration with these workers:
      | id     | ssh    | os    |
      | first  | first  | linux |
      | second | second | linux |
    And the manager has these workers registered:
      | id     | ssh    | workspace        | tailscale id |
      | first  | first  | /home/dev/first  | first        |
      | second | second | /home/dev/second | second       |
    And the tailnet shows these computers:
      | tailscale id | name       | dns                       | address    | online | this manager |
      | manager      | manager    | manager.example.ts.net    | 100.64.0.1 | yes    | yes          |
      | first        | first      | first.example.ts.net      | 100.64.0.1 | yes    | no           |
      | second       | second     | second.example.ts.net     | 100.64.0.1 | yes    | no           |
      | unapproved   | unapproved | unapproved.example.ts.net | 100.64.0.1 | yes    | no           |
    And every SSH alias resolves to its own name in the tailnet "example.ts.net"
    And every worker answers a fresh SSH session as "ubuntu" "26.04" on "x86_64", running on a "machine"
    And the approved revision is "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

  Scenario: One run deploys one revision, and never to a computer the fleet does not name
    Given deploying a worker reports these checks:
      | id       | status | summary |
      | verified | pass   | fixture |
    When converge applies the approved revision
    Then the revision was deployed to these workers, in order:
      | first  |
      | second |
    And every deployment was of the revision "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    And the report counts 1 computer on the tailnet that is no worker of the fleet
    And the report covers, in order:
      | first  |
      | second |

  Scenario: An offline worker stays in the report while a reachable one is deployed
    Given "second" is offline in the tailnet
    And deploying a worker reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision
    Then the revision was deployed to these workers, in order:
      | first |
    And the report covers, in order:
      | first  |
      | second |
    And the report shows "second" as "offline"
    And the fleet is not ready

  Scenario Outline: A worker that answers from <environment> is reported and never deployed
    Given every worker answers a fresh SSH session as "ubuntu" "26.04" on "x86_64", running on a "<environment>"
    And deploying a worker reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision
    Then the revision was deployed to no worker
    And every worker has a check that says "WORKER_ENVIRONMENT_UNSUPPORTED: <named>"
    And the fleet is not ready

    Examples:
      | environment | named     |
      | wsl         | WSL2      |
      | container   | container |

  Scenario: A worker below the minimum worker size is reported and never deployed
    The probe measures the machine before anything is installed on it.
    Given every worker answers a fresh SSH session as a "kvm" virtual machine with 2 CPUs, 1983 MiB of memory and a 40960 MiB root filesystem
    And deploying a worker reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision
    Then the revision was deployed to no worker
    And every worker has a check "platform:worker-size" that says "WORKER_SIZE_BELOW_MINIMUM: memory 1983 MiB < 3584 MiB"
    And every worker has a check "platform:machine-class" that says "Virtual machine (kvm)"
    And the fleet is not ready

  Scenario: A virtual worker of the minimum size is deployed
    Given every worker answers a fresh SSH session as a "kvm" virtual machine with 2 CPUs, 3584 MiB of memory and a 20480 MiB root filesystem
    And deploying a worker reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision
    Then the revision was deployed to these workers, in order:
      | first  |
      | second |

  Scenario: Workers are inspected while the manager converges, and deployed to only once it is done
    Inspecting a worker only reads it. Deploying waits: updating the manager
    may restart the proxy every worker is then verified against.
    Given the manager takes a moment to converge
    And deploying a worker reports these checks:
      | id       | status | summary |
      | verified | pass   | fixture |
    When converge applies the approved revision
    Then every worker had been inspected, and none deployed to, when the manager was done
    And the revision was deployed to these workers, in order:
      | first  |
      | second |

  Scenario: A failed canary stops promotion, and the workers after it are still inspected
    What a failed deployment threw may hold anything, so it is never reported.
    Given deploying a worker fails with the error "secret detail"
    When converge applies the approved revision with "first" as its canary
    Then the revision was deployed to these workers, in order:
      | first |
    And the report covers, in order:
      | first  |
      | second |
    And the checks of "second" include "ssh:fresh-session"
    And the last check of "second" says "FLEET_PROMOTION_BLOCKED"
    And "secret detail" appears nowhere in what is reported

  Scenario: A run that does not select the declared canary proves the revision on the first worker it selects
    Narrowing a run to some workers never promotes a new revision without a
    canary.
    Given deploying a worker reports these checks:
      | id              | status | summary                    |
      | ubuntu:baseline | fail   | UBUNTU_BASELINE_INCOMPLETE |
    When converge applies the approved revision with "retired" as its canary
    Then the revision was deployed to these workers, in order:
      | first |
    And the last check of "second" says "FLEET_PROMOTION_BLOCKED"

  Scenario: An offline canary hands the proof to the next reachable worker
    A worker that is powered off or being rebuilt is reported as offline, not
    as a blocked rollout: workers are cattle, and no single one stops the
    fleet from being updated.
    Given "first" is offline in the tailnet
    And deploying a worker reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision with "first" as its canary
    Then the revision was deployed to these workers, in order:
      | second |
    And the report names "second" as the canary
    And the report shows "first" as "offline"
    And no check of "first" says "FLEET_PROMOTION_BLOCKED"
    And "second" holds the approved revision
    And the fleet is not ready

  Scenario: A named canary that is reachable proves the revision first
    Given deploying a worker reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision with "second" as its canary
    Then the revision was deployed to these workers, in order:
      | second |
      | first  |
    And the report names "second" as the canary

  Scenario: A preview deploys nothing, and a worker the manager has not registered is still accounted for
    Given the manager has no registration for "second"
    And deploying a worker fails with the error "must not deploy"
    When converge previews the approved revision
    Then the report covers, in order:
      | first  |
      | second |
    And the first check of "second" says "FLEET_CONNECTION_REQUIRED"
    And nothing was applied
    And the revision was deployed to no worker

  Scenario: A replaced device blocks every write, even when SSH succeeds
    Given every registration records the tailscale id "old"
    And deploying a worker fails with the error "must not deploy"
    When converge applies the approved revision
    Then nothing was applied
    And every worker has a check that says "TAILSCALE_DEVICE_REPLACED"

  Scenario: A worker authorized for bootstrap over a trusted SSH route is deployed while it is offline
    The run still is not ready: nothing fresh from the tailnet says the worker
    is reachable.
    Given every registration authorizes bootstrap over SSH
    And "second" is offline in the tailnet
    And deploying a worker reports these checks:
      | id            | status | summary                                      |
      | fixture:apply | pass   | Applied; no fresh tailnet evidence supplied. |
    When converge applies the approved revision
    Then the revision was deployed to these workers, in order:
      | first  |
      | second |
    And the fleet is not ready
    And the report covers, in order:
      | first  |
      | second |
    And the report shows "second" as "offline"

  Scenario: Authorization to bootstrap over SSH never admits a changed device
    Given every registration authorizes bootstrap over SSH
    And every registration records the tailscale id "replaced"
    And deploying a worker fails with the error "must not deploy"
    When converge applies the approved revision
    Then nothing was applied

  Scenario: A missing monitoring account leaves the canary unready without holding the other workers back
    An account the canary still needs keeps the fleet from being ready, and
    that worker is not recorded as applied. It does not hold the revision
    back: a version check that has not run yet, and the rollout marker for a
    revision that has not been applied, are what the rollout is there to
    measure. A version check that ran and failed does hold the others.
    Given deploying "first" reports these checks:
      | id                | status | summary                        |
      | beszel:enrollment | fail   | BESZEL_ACCOUNT_REQUIRED        |
      | t3:end-to-end     | skip   | REQUIRED_ACCEPTANCE_UNVERIFIED |
    And deploying "second" reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision with "first" as its canary
    Then the revision was deployed to these workers, in order:
      | first  |
      | second |
    And the fleet is not ready
    And no check of "second" says "FLEET_PROMOTION_BLOCKED"
    And "first" is not recorded as having the revision applied
    And "second" holds the approved revision

  Scenario: A version check that ran and failed on the canary holds the other workers back
    Given deploying "first" reports these checks:
      | id        | status | summary        |
      | tool:mise | fail   | TOOL_MISMATCH  |
    And deploying "second" reports these checks:
      | id   | status | summary |
      | done | pass   | fixture |
    When converge applies the approved revision with "first" as its canary
    Then the revision was deployed to these workers, in order:
      | first |
    And the last check of "second" says "FLEET_PROMOTION_BLOCKED"

  Scenario: Warnings and skips are reported, and a run in which nothing failed is ready
    Given deploying a worker reports these checks:
      | id                         | status | summary                       |
      | workstation:configuration  | pass   | ok                            |
      | beszel:leftover            | warn   | LEFTOVER_FOUND                |
      | worker:power-loss-recovery | skip   | unobservable                  |
    When converge applies the approved revision
    Then the fleet is ready
    And these workers are recorded as having these revisions applied:
      | worker | revision                                 |
      | first  | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |
      | second | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |
    And these workers were announced as finished, in order:
      | first  |
      | second |

  Rule: A maintenance run goes one worker at a time, canary first

    Scenario: A worker a reboot left unready stops the workers after it
      A check that never stops promotion on its own (T3's end-to-end test)
      does once the worker was rebooted: it is not back to ready.
      Given deploying "first" reports these checks:
        | id             | status | summary                       |
        | worker:reboot  | pass   | Rebooted for maintenance      |
        | t3:end-to-end  | fail   | T3_PRIVATE_ROUTE_UNVERIFIED   |
      And deploying "second" reports these checks:
        | id   | status | summary |
        | done | pass   | fixture |
      When converge applies the approved revision with "first" as its canary, one worker at a time
      Then the revision was deployed to these workers, in order:
        | first |
      And the last check of "second" says "FLEET_PROMOTION_BLOCKED"

    Scenario: A Tailscale upgrade that did not complete stops the workers after it
      Given deploying "first" reports these checks:
        | id                       | status | summary                         |
        | worker:tailscale-upgrade | fail   | WORKER_TAILSCALE_UPGRADE_FAILED |
      And deploying "second" reports these checks:
        | id   | status | summary |
        | done | pass   | fixture |
      When converge applies the approved revision with "first" as its canary, one worker at a time
      Then the revision was deployed to these workers, in order:
        | first |
      And the last check of "second" says "FLEET_PROMOTION_BLOCKED"

    Scenario: A worker that came back ready lets the next one go
      Given deploying "first" reports these checks:
        | id            | status | summary                  |
        | worker:reboot | pass   | Rebooted for maintenance |
      And deploying "second" reports these checks:
        | id            | status | summary                  |
        | worker:reboot | pass   | Rebooted for maintenance |
      When converge applies the approved revision with "second" as its canary, one worker at a time
      Then the revision was deployed to these workers, in order:
        | second |
        | first  |
      And the fleet is ready

    Scenario: A worker left alone because an agent turn runs does not stop the others
      Given deploying "first" reports these checks:
        | id            | status | summary            |
        | worker:reboot | warn   | WORKER_REBOOT_BUSY |
      And deploying "second" reports these checks:
        | id   | status | summary |
        | done | pass   | fixture |
      When converge applies the approved revision with "first" as its canary, one worker at a time
      Then the revision was deployed to these workers, in order:
        | first  |
        | second |

  Rule: A parked worker is off on purpose
    A rented machine is stopped, or destroyed, while nobody needs it
    (homelab park). It is listed as parked, never contacted,
    never the canary, and the fleet is ready without it.

    Scenario: Parking the first worker does not block promotion to the others
      Given "first" was parked at "2026-11-11T20:00:00.000Z"
      And deploying a worker reports these checks:
        | id   | status | summary |
        | done | pass   | fixture |
      When converge applies the approved revision with "first" as its canary
      Then the revision was deployed to these workers, in order:
        | second |
      And the report names "second" as the canary
      And the report says "first" is parked, and was not contacted
      And the fleet is ready
