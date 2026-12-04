Feature: Checks run in tiers, inside hard time limits, and a failure stays queued

  A pull request finishes in two minutes, a release in five and a night in
  thirty. Those minutes are limits, not goals: every job of the workflow is
  stopped when its tier's limit is reached, and a stopped job fails and is
  queued like any other failure. What does not fit a limit moves to a slower
  tier: a pull request starts no machine, a release starts none either, and
  the night is where every real machine is tested. The night is its own
  workflow, so a green night does not publish a release, and a red one never
  holds a pull request or a release.

  Scenario: A readme change checks the repository and skips the slow machines
    When the pull request tier is planned for:
      | README.md |
    Then the plan runs "check"
    And the plan runs no feature
    And the plan skips "fresh"
    And the plan skips "agent"
    And the plan skips "manager_playbook"
    And the plan skips "manager_tests"
    And the plan's limit is 2 minutes

  Scenario: A releasing document change runs the rules that name it
    When the pull request tier is planned for:
      | docs/releasing.md |
    Then the plan runs "check"
    And the plan runs the "rules" feature
    And the plan skips "fresh"
    And the plan skips "agent"
    And the plan skips "manager_playbook"
    And the plan skips "manager_tests"

  Scenario: A bootstrap change starts no machine in a pull request
    A bare Ubuntu machine bootstrapped over SSH takes six minutes. The night
    runs it on every release and architecture.
    When the pull request tier is planned for:
      | src/remote-bootstrap.ts |
    Then the plan runs "check"
    And the plan skips "fresh"
    And the plan skips "agent"
    And the plan skips "manager"
    And the plan's fresh matrix is exactly:
      | release | architecture | runner | feature |

  Scenario: A release runs what a pull request runs, over every feature
    A merge was already checked as a pull request, so the release tier adds
    no machine to it.
    When the release tier is planned
    Then the plan runs "check"
    And the plan runs "state"
    And the plan runs "workflows"
    And the plan runs "ansible"
    And the plan runs every feature
    And the plan skips "fresh"
    And the plan skips "agent"
    And the plan skips "manager"
    And the plan lists the affected job and each job it runs
    And the plan's limit is 5 minutes

  Scenario: A night runs every machine, release and architecture
    When the nightly tier is planned
    Then the plan runs "fresh"
    And the plan runs "agent"
    And the plan runs "manager"
    And the plan runs "manager_tests"
    And the plan runs "manager_playbook"
    And the plan skips "check"
    And the plan's limit is 30 minutes
    And the plan's fresh matrix is every release, architecture and feature of "features/fresh-box"

  Scenario: A manager playbook change is linted in a pull request and converged at night
    When the pull request tier is planned for:
      | ansible/macos/manager.yml |
    Then the plan runs "ansible"
    And the plan skips "manager_playbook"
    And the plan skips "manager_tests"
    And the plan skips "fresh"
    And the plan skips "agent"

  Scenario: A change to the checks themselves runs the whole pull request set
    When the pull request tier is planned for:
      | .github/workflows/ci.yml |
    Then the plan runs "check"
    And the plan runs "ansible"
    And the plan runs "state"
    And the plan runs "workflows"
    And the plan runs "proxy"
    And the plan runs "cliproxy"
    And the plan runs every feature
    And the plan skips "fresh"
    And the plan skips "agent"
    And the plan skips "manager"
    And the plan lists the affected job and each job it runs

  Scenario: An empty diff runs the whole pull request set
    When the pull request tier is planned for nothing
    Then the plan skips "agent"
    And the plan skips "fresh"
    And the plan runs every feature

  Scenario: A dependency change runs every feature and no machine
    When the pull request tier is planned for:
      | package.json |
    Then the plan runs every feature
    And the plan runs "state"
    And the plan skips "manager"
    And the plan skips "fresh"
    And the plan skips "agent"

  Scenario: The features are split over jobs of about the same length
    The slowest job decides the pull request, so a directory is weighed
    where it is split. Every directory runs in one job and only one.
    When the release tier is planned
    Then the plan splits the features over 4 jobs
    And every feature runs in exactly one of them
    And the heaviest of them is under 40 seconds

  Scenario: A change inside one feature runs one job
    When the pull request tier is planned for:
      | features/rules/ci-tiers.feature |
    Then the plan runs the "rules" feature
    And the plan splits the features over 1 job

  Scenario: The event decides the tier
    Then "workflow_dispatch" of "main" on "main" is the "release" tier
    And "workflow_dispatch" of "renovate/foo" on "main" is the "pr" tier
    And "pull_request" of "feature" on "main" is the "pr" tier
    And "push" of "main" on "main" is the "release" tier
    And "schedule" of "main" on "main" is the "nightly" tier

  Scenario: A failed job is queued and a passed job closes its issue
    Then a "failure" result is "upsert"
    And a "cancelled" result is "upsert"
    And a "success" result is "close"
    And a "skipped" result is "leave"
    And the issue for tier "pr" and job "check" is titled "CI failure: pr / check"

  Scenario: CI checks a pull request, a push to main and a dispatch, and a night is its own workflow
    Then the "CI" workflow runs on "pull_request"
    And the "CI" workflow runs on "push"
    And the "CI" workflow runs on "workflow_dispatch"
    And the "CI" workflow does not run on "schedule"
    And its "affected" job has no condition
    And its "affected" job runs "bun .github/scripts/affected.ts"
    And its "required" job runs "bun .github/scripts/ci-issues.ts"
    And its "features" job takes its shards from the affected job
    And the "Nightly" workflow runs on "schedule"
    And the "Nightly" workflow runs on "workflow_dispatch"
    And the "Nightly" workflow does not run on "pull_request"
    And its "affected" job runs "bun .github/scripts/affected.ts nightly"
    And its "fresh-box" job takes its matrix from the affected job
    And its "gate" job runs "bun .github/scripts/ci-issues.ts"
    And ".github/workflows/nightly.yml" does not contain "Required checks"
    And ".github/workflows/nightly.yml" does not contain "release.yml"

  Scenario: Every job of a pull request or a release is stopped at the tier's limit
    The limit is the planned tier's: two minutes for a pull request and five
    for a release. A job that runs longer fails instead of holding the merge.
    Then the "CI" workflow runs on "pull_request"
    And every job of it is stopped after at most 5 minutes
    And its "features" job is stopped at the limit the affected job plans
    And the readme names the "Pull request" limit as "2 minutes"
    And the readme names the "Release" limit as "5 minutes"

  Scenario: Every job of a night is stopped at thirty minutes
    Then the "Nightly" workflow runs on "schedule"
    And every job of it is stopped after at most 30 minutes
    And the readme names the "Nightly" limit as "30 minutes"
    Then the "Ubuntu VM" workflow runs on "schedule"
    And its "vm" job is stopped after 30 minutes, or 50 minutes for the opt-in desktop baseline
    And its "queue" job is stopped after 5 minutes
    Then the "Tailnet" workflow runs on "schedule"
    And every job of it is stopped after at most 30 minutes

  Scenario: A failed publish is queued, and a run that released nothing is not
    A failed job of a release is work, the same way a failed check is. One
    open issue names the tier and the job, and the next green run of that
    job closes it. A run that releases nothing, because CI on main did not
    pass, skips its pack job and leaves any open issue as it is.
    Then the "Release" workflow's "queue" job needs "pack", "smoke" and "release"
    And its "queue" job runs "bun .github/scripts/ci-issues.ts"
    And its "queue" job sets "TIER" to "publish"
    And its "queue" job runs unless "pack" was skipped
    And its "queue" job may write issues

  Scenario: A failed check of a release is queued with the tier it ran in
    Then the "CI" workflow's "required" job needs "affected", "static", "features", "python", "state", "workflows" and "ansible"
    And its "required" job sets "TIER" to "${{ needs.affected.outputs.tier }}"
    And its "required" job may write issues

  Scenario: A machine test of the night queues a failure of its own
    A night's machine test never holds a release, so a failure is work
    queued for whoever picks it up: one open issue, closed by the next green
    run.
    Then the "Ubuntu VM" workflow's "queue" job needs "vm"
    And its "queue" job runs "bun .github/scripts/ci-issues.ts"
    And its "queue" job sets "TIER" to "vm"
    And its "queue" job runs whatever became of them
    And its "queue" job may write issues
    Then the "Tailnet" workflow's "queue" job needs "tailnet"
    And its "queue" job runs "bun .github/scripts/ci-issues.ts"
    And its "queue" job sets "TIER" to "tailnet"
    And its "queue" job runs whatever became of them
    And its "queue" job may write issues
    Then the "Load soak" workflow's "queue" job needs "soak"
    And its "queue" job runs "bun .github/scripts/ci-issues.ts"
    And its "queue" job sets "TIER" to "soak"
    And its "queue" job runs whatever became of them
    And its "queue" job may write issues
    Then the "Nightly" workflow's "gate" job needs "affected", "fresh-box", "agent-box" and "manager"
    And its "gate" job runs whatever became of them
    And its "gate" job may write issues

  Scenario: Catch-up queues a failure of its own
    A failure here means main is not checked and the release never starts.
    Then the "Catch up main" workflow's "queue" job needs "reconcile"
    And its "queue" job runs "bun .github/scripts/ci-issues.ts"
    And its "queue" job sets "TIER" to "catch-up"
    And its "queue" job runs whatever became of them
    And its "queue" job may write issues

  Scenario: Dependency updates queue a failure of their own
    A pin that cannot move or an hourly Renovate run that fails stops
    updates without a pull request to show it.
    Then the "Pins" workflow's "queue" job needs "pin"
    And its "queue" job runs "bun .github/scripts/ci-issues.ts"
    And its "queue" job sets "TIER" to "pins"
    And its "queue" job runs whatever became of them
    And its "queue" job may write issues
    Then the "Renovate" workflow's "queue" job needs "update" and "checks"
    And its "queue" job runs "bun .github/scripts/ci-issues.ts"
    And its "queue" job sets "TIER" to "renovate"
    And its "queue" job runs whatever became of them
    And its "queue" job may write issues
