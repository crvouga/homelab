Feature: What a machine becomes is declared, once
  Anything that changes a machine is an Ansible task or a mise pin, and a
  version or digest is written in one tracked file. The tables of exceptions
  here are what is not declared yet (docs/declared.md); they may only shrink.

  Rule: Only a playbook or a pin changes a machine

    Scenario: Playbooks use builtin modules and never a shell
      When every task of every playbook is read
      Then there are more than 100 tasks
      And every task uses an "ansible.builtin" module
      But no task uses any of these modules:
        | shell  |
        | raw    |
        | script |

    Scenario: A package a playbook installs names its exact version
      When every task of every playbook is read
      Then no package is installed in the state "latest"
      And only these packages are installed without an exact version:
        | playbook                           | package                    |
        | ansible/ubuntu/t3-desktop.yml      | {{ t3_desktop_libraries }} |

    Scenario: A download a playbook makes is checked against a pinned digest
      When every task of every playbook is read
      Then at least one task downloads a file
      And every download carries a "sha256" checksum

    Scenario: TypeScript changes a machine only through a playbook or a pin
      When the TypeScript sources are searched for commands that change a machine
      Then more than 100 source files were searched
      And only these files run such a command:
        | src/cli/fleet-sync-schedule.ts |
        | src/platform/launchd.ts        |
        | src/platform/systemd-user.ts   |

  Rule: A version or digest is written in one place

    Scenario Outline: mise is pinned with the digest of its archive for <platform>
      Then mise.toml pins the version of mise as a release number
      And mise.toml holds a SHA-256 digest named "mise_<platform>_sha256"

      Examples:
        | platform    |
        | linux_x64   |
        | linux_arm64 |
        | macos_x64   |
        | macos_arm64 |

    Scenario: The bootstrap script reads the mise pin and carries none of its own
      Then "bootstrap/bootstrap.sh" contains "MISE_VERSION=$(pin min_version)"
      But "bootstrap/bootstrap.sh" names no mise release number
      And "bootstrap/bootstrap.sh" does not contain "SHASUMS"

    Scenario: The Windows bootstrap reads the mise pin and carries none of its own
      Then "bootstrap/bootstrap.ps1" reads $MiseVersion from min_version in mise.toml
      But "bootstrap/bootstrap.ps1" names no mise release number

    Scenario: CI installs the mise version every machine gets, named only in mise.toml
      A workflow that wrote the version again would drift from the pin, and
      an update would have to find every copy.
      When the steps of the "CI" workflow that install mise are read
      Then there is at least one
      And each installs mise through ".github/actions/mise"
      And each names the tools it installs
      And ".github/actions/mise/action.yml" installs the mise version it reads from mise.toml
      And no workflow names a mise release number

    Scenario: The Ansible the manager runs is one locked release on one Python
      Then "ansible/pyproject.toml" requires one exact Python version
      And "ansible/pyproject.toml" depends on one exact ansible-core version
      And "ansible/uv.lock" locks that ansible-core version
      And "ansible/uv.lock" records SHA-256 hashes

    Scenario: The Beszel release is named once, in its lock
      Then the "hub" service in "ansible/monitoring/compose.yml" runs the image "image" of the Beszel lock
      And the "cloudflared" service in "ansible/monitoring/compose.yml" runs the image "tunnelImage" of the Beszel lock
      And the hub image of the Beszel lock is the locked version, pinned by digest
      And the agent unit starts the agent from the directory of the locked version
      And none of these files names the locked Beszel version:
        | ansible/monitoring/agent.yml            |
        | ansible/monitoring/agent-darwin.yml     |
        | ansible/monitoring/hub-darwin.yml       |
        | ansible/monitoring/hub-route-darwin.yml |
        | src/monitoring/beszel.ts                |
        | src/monitoring/enroll.ts                |

    Scenario: What bootstrap installs before Ansible exists is pinned by the policy right after
      When the packages "bootstrap/fleet-remote-bootstrap.sh" installs are read
      Then each is a package the Ubuntu policy pins

    Scenario: An Ubuntu release and its codename are named only by the Ubuntu policy
      Adding a release is a change to ansible/ubuntu/policy.json and its
      package pins. The scripts, playbooks, sources and schema take the
      releases from it; the test images are pinned where they are built.
      When the files under these directories are searched for a release or codename the Ubuntu policy accepts:
        | src       |
        | bootstrap |
        | ansible   |
        | schema    |
      Then only these files name one:
        | ansible/ubuntu/policy.json      |
        | ansible/ubuntu/tests/Dockerfile |
        | ansible/ubuntu/tests/README.md  |
        | ansible/ubuntu/tests/vm.py      |

    Scenario Outline: A stray <what> is caught
      When this text is searched for a release or codename the Ubuntu policy accepts:
        """
        <text>
        """
      Then it names one

      Examples:
        | what     | text                                       |
        | release  | [ "$VERSION_ID" = 26.04 ] && echo accepted |
        | codename | Suites: resolute resolute-updates          |

    Scenario: A release's own pins only replace pins the Ubuntu policy declares
      A release entry pins the versions of its own snapshot for packages the
      policy already pins; a name there that the policy does not pin is a
      misspelling, or a package nothing would measure.
      When the release entries of the Ubuntu policy are read
      Then each pins only packages the policy's "packages" pins
      And each pins only browser libraries the policy's "browser.packages" pins

    Scenario: A package version that contains a release number is not a release
      When this text is searched for a release or codename the Ubuntu policy accepts:
        """
        "build-essential": "12.12ubuntu2.26.04.2"
        """
      Then it names none

    Scenario: No policy value is declared without something that applies or measures it
      When every key of the macOS and Ubuntu policies is looked up in the playbooks, the sources and these features
      Then every key is read somewhere

  Rule: CI runs what machines run

    Scenario Outline: Every action in <workflow> runs at a named commit
      When the actions "<workflow>" uses are read
      Then there is at least one
      And each is pinned to a full commit, with its release in a comment

      Examples:
        | workflow                         |
        | .github/workflows/ci.yml         |
        | .github/workflows/release.yml    |
        | .github/workflows/pins.yml       |
        | .github/workflows/vm.yml         |
        | .github/workflows/soak.yml       |
        | .github/workflows/tailnet.yml    |
        | .github/workflows/cliproxy-health.yml |
        | .github/workflows/nightly.yml    |
        | .github/actions/mise/action.yml  |

    Scenario Outline: <workflow> takes nothing from the runner's distribution
      Then "<workflow>" does not contain "apt-get install"
      And "<workflow>" does not contain "setup-python"

      Examples:
        | workflow                      |
        | .github/workflows/ci.yml      |
        | .github/workflows/release.yml |
        | .github/workflows/nightly.yml |

    Scenario: The package manager is the Bun that mise pins
      Then package.json names the Bun version mise.toml pins as its package manager

  Rule: A pin is moved by a machine, or says why a person moves it
    A pin moved only by hand goes stale and is then moved in a large batch,
    the riskiest way to change a fleet.

    Scenario: The pins that carry digests are moved by the Pins workflow
      Renovate bumps a version but cannot compute the digests beside it.
      Then the "Pins" workflow runs on "schedule"
      And its "pin" job runs "bun bootstrap/pins.ts"
      And its "pin" job runs once for each of:
        | pin  |
        | mise |
        | t3   |
        | beszel |
        | ubuntu |
        | codex |
        | claude |
        | gemini |
        | copilot |
        | opencode |
        | grok |
        | antigravity |
        | cursor |

    Scenario: Renovate moves the tunnel image of the monitoring hub by tag and digest
      Then a custom manager of Renovate reads the tag and digest of "tunnelImage" in "ansible/monitoring/lock.json"

    Scenario: Renovate moves Tailscale on workers, once a release has had time to reach them
      A worker takes a newer Tailscale by itself and keeps it, so the pin lags
      what workers run and warns until it is raised. A worker older than the
      pin stops with TAILSCALE_UPGRADE_PENDING, so the pin follows a release
      only after workers have had two weeks to take it.
      Then a custom manager of Renovate reads the version of "tailscale" in "ansible/ubuntu/policy.json" as a release of "tailscale/tailscale"
      And Renovate moves "tailscale/tailscale" only to a release at least "14 days" old

    Scenario: Renovate keeps no dependency dashboard issue
      An issue that lists every pending update stays open for the life of
      the repository. Pending updates are the pull requests Renovate opens.
      Then Renovate keeps no dependency dashboard

    Scenario: Renovate reads security advisories that its token can see
      Renovate runs with the workflow's own token, which GitHub gives no
      access to Dependabot alerts. Asking for them fails the run. Advisories
      come from the public OSV database instead, and a fix for one still
      opens its own pull request.
      Then Renovate does not ask GitHub for Dependabot alerts
      And Renovate reads security advisories from OSV

    Scenario Outline: <pin> says why a person moves it
      Then docs/declared.md says "<pin>" is moved by a person, and why

      Examples:
        | pin                                      |
        | Docker Desktop on the manager            |
