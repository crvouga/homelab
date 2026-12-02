Feature: Every pull request is checked the way machines run

  Scenario: A service a check starts is pinned by digest
    When the service images of the "CI" workflow are read
    Then there is at least one
    And each is pinned by tag and SHA-256 digest

  Scenario: The fleet state check runs when the diff affects it and cannot skip the tools
    Then the "CI" workflow runs on "pull_request"
    And its "state" job runs when the affected job selects "state"
    And its "state" job sets "HOMELAB_TEST_LITESTREAM" to "required"
    And its "state" job points "HOMELAB_TEST_S3" at a local S3 service

  Scenario Outline: The <job> check runs when the diff affects it
    Then the "CI" workflow runs on "pull_request"
    And its "<job>" job runs when the affected job selects "<output>"

    Examples:
      | job       | output    |
      | static    | check     |
      | features  | check     |
      | python    | check     |
      | state     | state     |
      | workflows | workflows |
      | ansible   | ansible   |

  Scenario: The features run in the shards the affected job plans
    A job of the matrix runs the directories its shard names, with the tools
    every machine runs. A missing tool fails its scenarios instead of
    skipping them. The shard of a diff that reaches no feature is empty and
    runs nothing.
    Then the "CI" workflow runs on "pull_request"
    And its "features" job takes its shards from the affected job
    And its "features" job runs "bun test --parallel"
    And its "features" job sets "HOMELAB_TEST_VAULT" to "required"
    And its "features" job sets "HOMELAB_TEST_PNPM" to "required"
    And its "features" job sets "HOMELAB_TEST_PWSH" to "required"

  Scenario: Format, types and lint run beside the features
    Then the "CI" workflow runs on "pull_request"
    And its "static" job runs "bun run format"
    And its "static" job runs "bun run tc"
    And its "static" job runs "bun run lint"

  Scenario: A fresh worker is bootstrapped over SSH every night
    The cells come from the affected job: the night runs every accepted
    Ubuntu release and architecture and both features. A job that names a
    feature that does not exist fails instead of passing with nothing run.
    Then the "Nightly" workflow runs on "schedule"
    And its "fresh-box" job runs when the affected job selects "fresh"
    And its "fresh-box" job takes its matrix from the affected job
    And its "fresh-box" job runs "bun test features/fresh-box"
    And its "fresh-box" job sets "HOMELAB_TEST_FRESH_BOX" to "required"
    And its "fresh-box" job sets "HOMELAB_TEST_FRESH_BOX_RELEASE" to "${{ matrix.release }}"
    And its "fresh-box" job sets "HOMELAB_TEST_FRESH_BOX_FEATURE" to "${{ matrix.feature }}"

  Scenario: The monitoring agent is applied on a systemd machine every night
    Then the "Nightly" workflow runs on "schedule"
    And its "agent-box" job runs when the affected job selects "agent"
    And its "agent-box" job runs "bun test features/monitoring"
    And its "agent-box" job sets "HOMELAB_TEST_AGENT_BOX" to "required"

  Scenario: The Ansible scenarios of the features cannot skip when the diff affects them
    Then the "CI" workflow runs on "pull_request"
    And its "features" job runs when the affected job selects "check"
    And its "features" job sets "HOMELAB_TEST_ANSIBLE" to "required"

  Scenario: Every playbook is linted in the production profile, which syntax-checks it
    Then the "CI" workflow runs on "pull_request"
    And its "ansible" job runs when the affected job selects "ansible"
    And its "ansible" job runs "ansible-lint"
    And ".ansible-lint.yml" requires the profile "production"

  Scenario: Every pinned Ubuntu package is found in the pinned snapshot when the diff affects it
    A pin moved without its snapshot has no installation candidate, which a
    machine only learns when its baseline fails.
    Then the "CI" workflow runs on "pull_request"
    And its "ansible" job runs when the affected job selects "ansible"
    And its "ansible" job runs "ansible/ubuntu/tests/snapshot-pins.py"

  Scenario: The manager is checked on macOS every night
    The manager runs only on macOS: launchd, pmset and Docker Desktop are
    proven there and not by stand-ins alone. The manager playbook is converged
    on the runner, then applied again and checked, and neither may change
    anything. The one administrator grant (sudoers, newsyslog drop-in, T3
    policy) is applied the same way, with the runner's sudo. A macOS runner
    takes longer to start than a pull request may spend, so only the night
    runs it.
    Then the "Nightly" workflow runs on "schedule"
    And its "manager" job runs when the affected job selects "manager"
    And its "manager" job runs on "macos-latest"
    And its "manager" job runs "bun test"
    And its "manager" job runs "ansible/macos/manager.yml"
    And its "manager" job runs "converge --check --diff"
    And its "manager" job runs "changed=0"
    And its "manager" job runs "ansible/macos/manager-privilege.yml"

  Scenario: The real Ubuntu machine is tested every night and can be run by hand
    Then the "Ubuntu VM" workflow runs on "schedule"
    And the "Ubuntu VM" workflow runs on "workflow_dispatch"
    And its "vm" job runs "bun ansible/ubuntu/tests/run-vm.ts"

  Scenario: Tailnet enrolment is tested every night against a self-hosted control plane and can be run by hand
    Then the "Tailnet" workflow runs on "schedule"
    And the "Tailnet" workflow runs on "workflow_dispatch"
    And its "tailnet" job runs "bun test features/tailnet-box"
    And its "tailnet" job sets "HOMELAB_TEST_TAILNET_BOX" to "required"

  Scenario: The load soak is tested every week, never before a merge
    Then the "Load soak" workflow runs on "schedule"
    And the "Load soak" workflow runs on "workflow_dispatch"
    And the "Load soak" workflow does not run on "pull_request"

  Scenario: A release stamps the commit it is published from into the package
    converge run from the package converges every machine to the commit the
    package names, so a release that does not name one cannot move a fleet.
    When the "Pack the release" step of the "Release" workflow is read
    Then it runs "npm pkg set gitHead=\"$(git rev-parse HEAD)\"" before "npm pack"
    And it runs "npm pkg set gitCommittedAt=\"$(git log -1 --format=%cs HEAD)\"" before "npm pack"

  Scenario: Nothing is published until the packed release ran
    A broken bin path or a file missing from the package fails the run before
    npm sees anything. The real machines are the night's: they never hold a
    release, because a release is checked and published within five minutes.
    Then the "Release" workflow's "release" job needs "pack" and "smoke"
    And its "smoke" job runs "bun bootstrap/package-smoke.ts"
    And its "smoke" job runs once for each of:
      | node |
      | 22   |
      | 24   |
    And the "Release" workflow has no "vm" job
    And the "Release" workflow has no "tailnet" job
    When the "Publish to npm" step of the "Release" workflow is read
    Then it runs "npm publish \"$TARBALL\"" before "--provenance"

  Scenario: A version that is on npm from another commit is never tagged on this one
    A release that published and then failed leaves its version on npm with
    no tag. The next merge computes the same version: tagging it there would
    name a commit the package does not hold.
    When the "Publish to npm" step of the "Release" workflow is read
    Then it runs "npm view \"$NAME@$VERSION\" gitHead" before "npm publish"
    And it runs "[ \"$published\" = \"$COMMIT\" ]" before "exit 1"

  Scenario: A release is described by the commits it contains
    When the "Tag and release" step of the "Release" workflow is read
    Then it runs "gh release create" before "--notes-file"

  Scenario: Fixture setup and snapshot example updates are tested without a machine
    Then the "CI" workflow runs on "pull_request"
    And its "python" job runs "bun run test:vm-setup"
