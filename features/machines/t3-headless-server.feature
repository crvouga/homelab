Feature: A headless worker runs the pinned T3 server, with no display
  A server image has no display manager, no desktop session, no GPU and
  nobody to log in. A worker whose session is "headless" (fleet.json
  features.session) runs the pinned T3 server instead of the desktop app: the
  native archive the same release ships beside the desktop package, which the
  toolchain installs on every worker. `t3 serve` runs the server the desktop
  app embeds, with no browser. It is a lingering user service, so it starts
  at boot with nobody logged in, and it listens where the desktop app does:
  the private route, the policy, the provider instances, the recovery timer
  and the checks are the same for both session types. ~/.t3 is kept when a
  worker changes type. As for the desktop app, a playbook changes the machine
  and this only measures the result.

  Background:
    Given the pinned T3 release is "0.1.8", installed at "/managed/t3"

  Scenario: A running server is checked without a restart or pairing
    Given these commands answer:
      | command                                             | answer           |
      | t3 --version                                        | prints t3 v0.1.8 |
      | systemctl --user is-active t3code-headless.service  | succeeds         |
      | systemctl --user is-enabled t3code-headless.service | succeeds         |
    When the headless worker's T3 server is converged
    Then the check passes
    And the summary of the check is "Pinned T3 server is enabled as a lingering user service and running, with no display. Private routing, policy and pairing remain separate checks."
    And no command with any of these words was run:
      | start                  |
      | restart                |
      | stop                   |
      | pair                   |
      | t3code-desktop.service |

  Scenario: A server the play left stopped is reported, not started from here
    Given these commands answer:
      | command                                             | answer           |
      | t3 --version                                        | prints t3 v0.1.8 |
      | systemctl --user is-active t3code-headless.service  | fails            |
      | systemctl --user is-enabled t3code-headless.service | succeeds         |
    When the headless worker's T3 server is converged
    Then the summary of the check is "T3_SERVER_STOPPED"
    And the remedy of the check contains "needs no login"
    And no command with the word "start" was run

  Scenario: A failed installation is reported and nothing is started
    Given these commands answer:
      | command      | answer           |
      | t3 --version | prints t3 v0.1.8 |
    And installing the T3 server fails
    When the headless worker's T3 server is converged
    Then the summary of the check is "T3_SERVER_INSTALL_FAILED"
    And no command with the word "start" was run

  Scenario: A launcher of another release stops the installation, as on a desktop worker
    Given these commands answer:
      | command                                                                    | answer           |
      | t3 --version                                                               | prints t3 v0.1.9 |
      | systemctl --user show --property=ExecStart --value t3code-headless.service | fails            |
      | cat /opt/T3 Code (Nightly)/.personal-fleet-version | fails |
    When the headless worker's T3 server is converged
    Then the summary of the check is "T3_EXECUTABLE_OWNER_CONFLICT"
    And the policy was not staged

  Scenario: The release the fleet installed last is upgraded to the pin, as on a desktop worker
    Given these commands answer:
      | command                                                                    | answer                                                                                     |
      | t3 --version                                                               | prints t3 v0.1.6                                                                           |
      | systemctl --user show --property=ExecStart --value t3code-headless.service | prints { path=/home/dev/.local/share/personal/tools/t3-0.1.6-linux-x64/t3 ; argv[]=/home/dev/.local/share/personal/tools/t3-0.1.6-linux-x64/t3 serve ; } |
      | systemctl --user is-active t3code-headless.service                         | succeeds                                                                                   |
      | systemctl --user is-enabled t3code-headless.service                        | succeeds                                                                                   |
    When the headless worker's T3 server is converged
    Then the check passes
    And the policy was staged

  Scenario: A former fleet desktop launcher migrates to the managed native server
    Given these commands answer:
      | command | answer |
      | t3 --version | prints t3 v0.1.6 |
      | systemctl --user show --property=ExecStart --value t3code-headless.service | prints { path=/home/dev/.local/share/personal/tools/t3-0.1.8-linux-x64/t3 ; } |
      | cat /opt/T3 Code (Nightly)/.personal-fleet-version | prints T3-Code-0.1.6-amd64.deb |
      | systemctl --user is-active t3code-headless.service | succeeds |
      | systemctl --user is-enabled t3code-headless.service | succeeds |
    When the headless worker's T3 server is converged
    Then the check passes
    And the policy was staged

  Scenario: The installed release is the versioned server the unit runs
    Given these commands answer:
      | command                                                                     | answer                                                                                                                                         |
      | curl --fail --silent --max-time 10 http://127.0.0.1:3773/.well-known/t3/environment | prints {"environmentId":"e","serverVersion":"0.1.8-nightly.20261106.4262"}                                                       |
      | systemctl --user show --property=ExecStart --value t3code-headless.service  | prints { path=/home/dev/.local/share/personal/tools/t3-0.1.8-nightly.20261106.4262-linux-x64/t3 ; argv[]=/home/dev/.local/share/personal/tools/t3-0.1.8-nightly.20261106.4262-linux-x64/t3 serve ; } |
      | cat /run/user/1000/personal-t3-restart-pending                              | fails                                                                                                                                          |
    When the release of the T3 of a headless worker is checked
    Then the check passes
    And the summary of the check is "The running T3 server is the installed release 0.1.8-nightly.20261106.4262."

  Scenario: The server's unit needs no display, no graphical session and no login
    Then "ansible/ubuntu/t3-headless.yml" declares the unit "t3code-headless.service" with these lines:
      | ExecStart="{{ t3_server_path }}" serve --mode web --host 127.0.0.1 --port 3773 --base-dir %h/.t3 --no-browser |
      | Environment=T3CODE_HOME=%h/.t3                                                                                 |
      | Restart=always                                                                                                 |
      | WantedBy=default.target                                                                                        |
    And "ansible/ubuntu/t3-headless.yml" declares the unit "t3code-headless.service" with no line containing "graphical-session"
    And "ansible/ubuntu/t3-headless.yml" declares the unit "t3code-headless.service" with no line containing "ozone"

  Scenario: The desktop app's unit keeps its session and stores passwords in a file
    An unattended worker leaves the login keyring locked. Chromium's
    password store is basic, a file under T3CODE_HOME, and DbusSecretPortal
    is disabled, so the desktop app never calls libsecret or the XDG Secret
    portal, a locked keyring cannot stop T3 from serving, and GNOME Keyring
    never stalls GNOME Remote Desktop's session credential lookup in an
    unlock prompt. The RDP credential stays in the volatile session keyring.
    Then "ansible/ubuntu/t3-desktop.yml" declares the unit "t3code-desktop.service" with these lines:
      | PartOf=graphical-session.target                                                                                      |
      | ExecStart="{{ t3_desktop_dir }}/t3code" --ozone-platform=x11 --password-store=basic --disable-features=DbusSecretPortal |
      | Environment=ELECTRON_PASSWORD_STORE=basic                                                                            |
      | WantedBy=graphical-session.target                                                                                    |

  Rule: What bounds and recovers the desktop app bounds and recovers the server
    The agents T3 starts are transient scopes of the user manager
    (`systemd-run --user --scope`, in app-t3code-agents.slice), never part of
    the unit that started them, so their limits, the pressure guard's cgroup
    paths and a restart of T3 do not depend on which unit runs it. Only the
    native headless server loads the GitHub read guard.

    Scenario Outline: The server's unit declares the stop, recovery and reserve settings of the desktop app
      Then "ansible/ubuntu/t3-headless.yml" declares the unit "t3code-headless.service" with these lines:
        | <line> |
      And "ansible/ubuntu/t3-desktop.yml" declares the unit "t3code-desktop.service" with these lines:
        | <line> |

      Examples:
        | line                                                          |
        | Restart=always                                                |
        | RestartSec=5                                                  |
        | KillMode=mixed                                                |
        | SendSIGKILL=yes                                               |
        | TimeoutStopSec={{ t3Service.stopTimeoutSeconds }}             |
        | TimeoutAbortSec={{ t3Service.stopTimeoutSeconds }}            |
        | CPUWeight=1000                                                |
        | IOWeight=1000                                                 |
        | MemoryLow={{ sizing.t3ReservedMiB }}M                         |
        | OOMScoreAdjust=100                                            |
        | ManagedOOMPreference=avoid                                    |
        | Environment=TMPDIR=/var/tmp                                   |
        | Environment=NODE_OPTIONS=--max-old-space-size={{ sizing.agentBuildMiB }} |
        | Environment=BASH_ENV=/usr/local/lib/personal-fleet-agent-tool/agent-tool.bash |

    Scenario: Replacing the base service leaves its GitHub guard and build heap in a drop-in
      Then "ansible/ubuntu/t3-headless.yml" declares the unit "t3code-headless.service.d/60-homelab-github.conf" with these lines:
        | [Service] |
        | Environment="NODE_OPTIONS=--max-old-space-size={{ sizing.agentBuildMiB }} --require=%h/.t3/bin/t3-github.mjs" |
      And "ansible/ubuntu/t3-headless.yml" declares the unit "t3code-headless.service" with no line containing "--require="

    Scenario: The server's unit delegates nothing, because it has no renderers to bound
      The desktop app's unit delegates the memory controller and keeps its own
      processes in a subgroup (`Delegate=memory`, `DelegateSubgroup=app`) so
      that the Electron renderers can be moved into a subgroup with a memory
      ceiling (t3-renderers.py, worker:t3-renderers). The server starts no
      renderer, and that check is asked of desktop workers only.
      Then "ansible/ubuntu/t3-desktop.yml" declares the unit "t3code-desktop.service" with these lines:
        | Delegate=memory         |
        | DelegateSubgroup=app    |
      And "ansible/ubuntu/t3-headless.yml" declares the unit "t3code-headless.service" with no line containing "Delegate"
