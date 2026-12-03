Feature: A fleet is a project of your own, run with the published package
  A fleet is a fleet.json in a project, and the homelab CLI run from inside
  it. The CLI names that file for the whole command and for everything the
  command starts in another directory. The package itself says which commit it
  was published from: that is the revision every machine has to run.

  Background:
    Given a project with the directory "machines/notes"

  Rule: The CLI uses the fleet.json of the project it is run from

    Scenario: Outside a project there is no fleet configuration
      When the fleet configuration is looked for from "machines/notes"
      Then no fleet configuration is found

    Scenario Outline: The closest fleet.json at or above "<directory>" is the fleet configuration
      Given the project's "fleet.json" holds:
        """
        {"version":3,"manager":{"id":"manager-mac"}}
        """
      When the fleet configuration is looked for from "<directory>"
      Then the fleet configuration found is the project's "fleet.json"

      Examples:
        | directory      |
        | .              |
        | machines/notes |

    Scenario: The project's fleet.json is named for the command and everything it starts
      converge re-runs itself from another directory, so the file is named in
      the environment the command passes on.
      Given the project's "fleet.json" holds:
        """
        {"version":3,"manager":{"id":"manager-mac"}}
        """
      And an environment that names nothing
      When homelab is run in "machines/notes"
      Then homelab uses the project's "fleet.json"
      And the environment names the project's "fleet.json" as HOMELAB_CONFIG

    Scenario: Another tool's fleet.json is passed over
      The two files below the project's own are closer to the working
      directory, but neither is a fleet configuration.
      Given the project's "fleet.json" holds:
        """
        {"version":3,"manager":{"id":"manager-mac"}}
        """
      And the project's "machines/notes/fleet.json" holds:
        """
        {"vehicles":[]}
        """
      And the project's "machines/fleet.json" holds:
        """
        not json
        """
      When the fleet configuration is looked for from "machines/notes"
      Then the fleet configuration found is the project's "fleet.json"

    Scenario: A file named in HOMELAB_CONFIG wins, and a relative one is anchored where the command is run
      It is anchored because converge re-runs itself from another directory.
      Given the project's "fleet.json" holds:
        """
        {"version":3,"manager":{"id":"manager-mac"}}
        """
      And an environment that names "other/fleet.json" as HOMELAB_CONFIG
      When homelab is run in "machines/notes"
      Then homelab uses the project's "machines/notes/other/fleet.json"
      And the environment names the project's "machines/notes/other/fleet.json" as HOMELAB_CONFIG

    Scenario: Outside a project nothing is named and the stored configuration is used
      Given an environment that names nothing
      When homelab is run in "machines/notes"
      Then homelab uses no project configuration
      And the environment still names nothing

  Rule: A published package knows the commit it is; a checkout does not

    Scenario: This checkout's manifest carries no version and no commit
      When this checkout says what it is
      Then it says at least:
        | version     | 0.0.0-development |
        | revision    | null              |
        | committedAt | null              |

    Scenario: A published package names its version and the commit it was published from
      Given a package whose manifest is:
        """
        {"name":"@scope/homelab","version":"1.4.0","gitHead":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","gitCommittedAt":"2026-12-01"}
        """
      When the package says what it is
      Then it says exactly:
        | name        | @scope/homelab                         |
        | version     | 1.4.0                                    |
        | revision    | aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa |
        | committedAt | 2026-12-01                               |
        | issues      | null                                     |

    Scenario Outline: A fork sends its users to its own issue tracker, in either npm form
      Given a package whose manifest is:
        """
        {"name":"@scope/homelab","version":"1.4.0","gitHead":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bugs":<bugs>}
        """
      When the package says what it is
      Then its issue tracker is "https://git.example.com/scope/homelab/issues"

      Examples:
        | bugs                                                     |
        | "https://git.example.com/scope/homelab/issues"         |
        | {"url":"https://git.example.com/scope/homelab/issues"} |

    Scenario Outline: Anything but an https address is no issue tracker
      Given a package whose manifest is:
        """
        {"name":"@scope/homelab","version":"1.4.0","gitHead":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","bugs":<bugs>}
        """
      When the package says what it is
      Then it names no issue tracker

      Examples:
        | bugs                         |
        | "issues"                     |
        | {"email":"bugs@example.com"} |
        | 7                            |

    Scenario Outline: Anything but a full commit is no revision to converge a fleet to
      Given a package whose manifest is:
        """
        {"name":"@scope/homelab","version":"1.4.0","gitHead":<gitHead>}
        """
      When the package says what it is
      Then it names no revision

      Examples:
        | gitHead                                    |
        | "main"                                     |
        | "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"  |
        | "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" |
        | 7                                          |

    Scenario: A manifest without a commit names no revision
      Given a package whose manifest is:
        """
        {"name":"@scope/homelab","version":"1.4.0"}
        """
      When the package says what it is
      Then it names no revision

    Scenario Outline: Anything but a calendar date is no commit date
      Given a package whose manifest is:
        """
        {"name":"@scope/homelab","version":"1.4.0","gitHead":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","gitCommittedAt":<date>}
        """
      When the package says what it is
      Then it names no commit date

      Examples:
        | date         |
        | "yesterday"  |
        | "2026-13-01" |
        | 7            |

    Scenario Outline: A run is told which release it is, and anything else is not one
      When the release "<told>" is read
      Then the release is <release>

      Examples:
        | told                                          | release                                                                          |
        | 0.23.14:952dd2ba7785aaaaaaaaaaaaaaaaaaaaaaaaaaaa:2026-12-01 | {"version":"0.23.14","revision":"952dd2ba7785aaaaaaaaaaaaaaaaaaaaaaaaaaaa","committedAt":"2026-12-01"} |
        | 0.0.0-development::                               | {"version":"0.0.0-development","revision":null,"committedAt":null}              |
        | 0.23.14                                       | null                                                                             |
        | :aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:2026-12-01 | null                                                                          |

    Scenario: A checkout names its own commit, that commit's date and the nearest release it can see
      A fleet-owned checkout stays at the development version, so the release
      a run names comes from Git: HEAD, its date, and the nearest tag.
      Given a checkout made on "2026-12-03" at release "1.4.0"
      When the release this process runs is read from that checkout
      Then the release names version "1.4.0" committed on "2026-12-03" at that checkout's own commit

    Scenario: A checkout with no tag stays at the development version and still names its commit
      Given a checkout made on "2026-12-03" at release "none"
      When the release this process runs is read from that checkout
      Then the release names version "0.0.0-development" committed on "2026-12-03" at that checkout's own commit

    Scenario: A hand-off that only knows the development version has told this checkout nothing
      The process that starts the checkout may itself be an unstamped
      manifest. The checkout then reads its own commit.
      Given a checkout made on "2026-12-03" at release "1.4.0"
      And the process was told "0.0.0-development::"
      When the release this process runs is read from that checkout
      Then the release names version "1.4.0" committed on "2026-12-03" at that checkout's own commit

    Scenario: A hand-off that names a commit is the release, ahead of the checkout's own
      Given a checkout made on "2026-12-03" at release "1.4.0"
      And the process was told "0.23.14:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:2026-12-01"
      When the release this process runs is read from that checkout
      Then the release is {"version":"0.23.14","revision":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","committedAt":"2026-12-01"}

    Scenario: The date of a commit this checkout holds is its commit date
      A shallow checkout holds only the commits it fetched, so the commit is
      one this scenario makes, not one that happens to be in history.
      Given a checkout made on "2026-12-02" at release "none"
      When the date of that checkout's own commit is read
      Then the commit date is "2026-12-02"

    Scenario: A commit this checkout does not hold has no commit date
      Given the commit "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" was made on "2026-12-02"
      When its commit date is read
      Then it names no commit date

  Rule: The worker probe uses the revision it is started in

    The account probe is one bundled script on the worker's standard input.
    It has no file of its own, and the directory above the revision is not a
    package. Provider playbooks are read from that revision.

    Scenario: A probe on standard input reads the revision as its package
      Given an applied revision whose package is only in that revision
      When the account probe reads its package root from standard input in that revision
      Then the package root is the revision

  Rule: Code run from a checkout uses the homelab checkout the command is started in

    Scenario: The workspace is the checkout above the working directory
      A homelab checkout, as opposed to any other project, is the one that
      holds the manager run script.
      Given the project's "bootstrap/fleet-manager-run.sh" holds:
        """
        #!/bin/sh
        """
      And an environment that names nothing
      When the settings are resolved in "machines/notes"
      Then the workspace is the project
