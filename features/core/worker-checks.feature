# ␊ stands for a line break.
Feature: What is measured on a worker
  A worker is measured where it runs, by commands that only read. A check
  passes on what was observed, never on what an installer once recorded, and
  it reports what it concluded, not what a command printed.

  Rule: Unattended Vault access counts only when the worker's last renewal succeeded and its policy allows the read

    Background:
      Given these commands print:
        | command                                            | prints                                                 |
        | gh                                                 | example-user                                           |
        | vault token lookup                                 | {"data":{"renewable":true,"period":86400,"ttl":80000}} |
        | vault                                              | PRIVATE_SENTINEL_TOKEN                                 |
        | systemctl --user show personal-worker-auth.service | Result=success␊ExecMainStatus=0                        |
      And every other command prints '{"data":[{"id":"model"}]}'

    Scenario Outline: A renewal job whose last run <outcome> leaves "worker:vault-renewal" <verdict>
      An active timer says when renewal runs, not that it works.
      Given these commands print:
        | command                                            | prints    |
        | systemctl --user show personal-worker-auth.service | <renewal> |
      When the access of the worker is checked
      Then the check "worker:vault-renewal" <verdict>
      And the summary of the check "worker:vault-renewal" mentions "<summary>"
      And nothing reported contains "PRIVATE_SENTINEL"

      Examples:
        | outcome           | renewal                           | verdict | summary                 |
        | succeeded         | Result=success␊ExecMainStatus=0   | passes  | last renewal succeeded  |
        | failed            | Result=exit-code␊ExecMainStatus=1 | fails   | VAULT_RENEWAL_FAILING   |
        | has not run yet   | ExecMainStatus=0                  | passes  | last renewal succeeded  |

    Scenario Outline: A worker whose Vault token <situation> needs its own unattended identity
      Given the command "vault token lookup" <answer>
      When the access of the worker is checked
      Then the check "worker:vault-renewal" fails
      And the summary of the check "worker:vault-renewal" mentions "UNATTENDED_VAULT_IDENTITY_REQUIRED"

      Examples:
        | situation           | answer                                                          |
        | is missing          | fails                                                           |
        | cannot be renewed   | prints '{"data":{"renewable":false,"period":0,"ttl":3000}}'     |

  Rule: A secret the worker could not read is one fault, owned by the check of its own Vault login
    Every worker reads its secrets with a Vault session of its own. When that
    session has lapsed, or Vault does not answer the worker, a secret is
    neither missing nor forbidden by a policy: "worker:vault-renewal" owns the
    fault and says which it is, and the check that needed the secret names it.
    Vault answers a lapsed session with the same 403 as a policy that
    refuses, so the session is asked for before a policy is blamed.

    Background:
      Given these commands print:
        | command                                            | prints                          |
        | gh                                                 | another-account                 |
        | systemctl --user show personal-worker-auth.service | Result=success␊ExecMainStatus=0 |
      And every other command prints '{"data":[{"id":"model"}]}'
      And the command "vault token lookup" fails

    Scenario Outline: A worker whose Vault <state> says so once, and its GitHub check names that check
      Given the command "vault kv get" fails with the error "<refusal> PRIVATE_SENTINEL"
      And the command "vault status" <status>
      When the access of the worker is checked
      Then the check "worker:vault-renewal" fails
      And the summary of the check "worker:vault-renewal" mentions "<code>"
      And the remedy of the check "worker:vault-renewal" mentions "<remedy>"
      And the check "worker:github-sync" fails
      And the summary of the check "worker:github-sync" mentions "SECRET_READ_BLOCKED by worker:vault-renewal"
      And the remedy of the check "worker:github-sync" mentions "<blocked>"
      And nothing reported contains "PRIVATE_SENTINEL"

      Examples:
        | state           | refusal                                   | status                  | code                               | remedy                                | blocked                                               |
        | session lapsed  | Code: 403. Errors: * permission denied    | prints '{"sealed":false}' | UNATTENDED_VAULT_IDENTITY_REQUIRED | Enroll this worker’s own periodic     | this machine is not logged in to the secrets provider |
        | does not answer | dial tcp: connect: connection refused     | fails                   | VAULT_UNREACHABLE                  | a new token does not help             | logging in again does not help                        |

    Scenario: A Vault that does not answer the worker is not answered with a new token
      Given the command "vault kv get" fails
      And the command "vault status" fails
      When the access of the worker is checked
      Then the summary of the check "worker:vault-renewal" mentions "VAULT_UNREACHABLE"
      And the remedy of the check "worker:vault-renewal" mentions "issue none"
      And the remedy of the check "worker:vault-renewal" mentions "vault status -address=https://vault.example.com"

  Rule: Recovery after a power loss never passes without a firmware setting that was read

    Scenario: A worker whose firmware cannot be read is skipped
      Given every command fails
      When the recovery of the worker after a power loss is checked
      Then the check "worker:power-loss-recovery" is skipped

    Scenario: A worker whose firmware powers on after a power loss passes
      Given every command prints:
        """
        {"BiosSettings":[{"Name":"State After G3","BiosSettingCurrentValue":"S0 State"}]}
        """
      When the recovery of the worker after a power loss is checked
      Then the check "worker:power-loss-recovery" passes

    Scenario: A setting written and waiting for the next boot already counts
      Given every command prints:
        """
        {"BiosSettings":[{"Name":"AfterPowerLoss","BiosSettingCurrentValue":"Power Off","BiosSettingTargetValue":"Power On"}]}
        """
      When the recovery of the worker after a power loss is checked
      Then the check "worker:power-loss-recovery" passes

    Scenario: A worker whose firmware stays off after a power loss fails
      Given every command prints:
        """
        {"BiosSettings":[{"Name":"AfterPowerLoss","BiosSettingCurrentValue":"Stay Off","BiosSettingPossibleValues":["Stay Off","Power On"]}]}
        """
      When the recovery of the worker after a power loss is checked
      Then the check "worker:power-loss-recovery" fails
      And the summary of the check "worker:power-loss-recovery" mentions "POWER_LOSS_RECOVERY_UNSET"
      And the remedy of the check "worker:power-loss-recovery" mentions "converge"

  Rule: Wi-Fi power saving is disabled on workers with an active Wi-Fi link
    NetworkManager defaults to wifi.powersave = 3 on Ubuntu, causing latency
    spikes and packet drops on always-on workers. Wired-only or headless
    workers with no active Wi-Fi interface report not-applicable.

    Scenario: A worker with no active Wi-Fi interface reports not-applicable
      Given these commands print:
        | command                                        | prints                    |
        | nmcli -t -f DEVICE,TYPE,STATE device status    | eth0:ethernet:connected   |
      When the worker's Wi-Fi power saving is checked
      Then the check "worker:wifi-powersave" is not applicable

    Scenario: An active Wi-Fi worker with the drop-in and power_save off passes
      Given these commands print:
        | command                                                               | prints                                  |
        | nmcli -t -f DEVICE,TYPE,STATE device status                           | wlan0:wifi:connected                    |
        | cat /etc/NetworkManager/conf.d/zz-personal-fleet-wifi-powersave.conf  | [connection]\nwifi.powersave = 2\n      |
        | /usr/sbin/iw dev wlan0 get power_save                                 | Power save: off                         |
      When the worker's Wi-Fi power saving is checked
      Then the check "worker:wifi-powersave" passes

    Scenario: An active Wi-Fi worker without the managed drop-in fails
      Given these commands print:
        | command                                        | prints                  |
        | nmcli -t -f DEVICE,TYPE,STATE device status    | wlan0:wifi:connected    |
      And the command "cat /etc/NetworkManager/conf.d/zz-personal-fleet-wifi-powersave.conf" fails
      When the worker's Wi-Fi power saving is checked
      Then the check "worker:wifi-powersave" fails
      And the summary of the check "worker:wifi-powersave" mentions "WIFI_POWERSAVE_UNCONFIGURED"

    Scenario: An active Wi-Fi worker whose interface still has power_save on fails
      Given these commands print:
        | command                                                               | prints                                  |
        | nmcli -t -f DEVICE,TYPE,STATE device status                           | wlan0:wifi:connected                    |
        | cat /etc/NetworkManager/conf.d/zz-personal-fleet-wifi-powersave.conf  | [connection]\nwifi.powersave = 2\n      |
        | /usr/sbin/iw dev wlan0 get power_save                                 | Power save: on                          |
      When the worker's Wi-Fi power saving is checked
      Then the check "worker:wifi-powersave" fails
      And the summary of the check "worker:wifi-powersave" mentions "WIFI_POWERSAVE_ENABLED"

    Scenario: An active Wi-Fi worker with the drop-in but unreadable runtime state warns
      Given these commands print:
        | command                                                               | prints                                  |
        | nmcli -t -f DEVICE,TYPE,STATE device status                           | wlan0:wifi:connected                    |
        | cat /etc/NetworkManager/conf.d/zz-personal-fleet-wifi-powersave.conf  | [connection]\nwifi.powersave = 2\n      |
      And the command "/usr/sbin/iw dev wlan0 get power_save" fails
      When the worker's Wi-Fi power saving is checked
      Then the check "worker:wifi-powersave" warns
      And the summary of the check "worker:wifi-powersave" mentions "WIFI_POWERSAVE_UNVERIFIED"

  Rule: Outbound internet and DNS must work over the active default route
    On a multi-homed worker, a wired interface with a lower default-route
    metric pointing at a dead uplink can leave LAN Tailscale and SSH green
    while T3 Connect and provider APIs time out.

    Scenario: A worker whose active default route reaches the internet and resolves DNS passes
      Given these commands print:
        | command                                                                                                                     | prints                                                                                                    |
        | /usr/sbin/ip -4 route show default                                                                                          | default via 192.0.2.1 dev eth0 proto dhcp metric 100\ndefault via 198.51.100.1 dev wlan0 proto dhcp metric 600 |
        | getent ahosts github.com                                                                                                    | 140.82.114.4    STREAM github.com                                                                         |
        | curl --disable --silent --noproxy * --max-time 5 --head --output /dev/null --write-out %{http_code} https://github.com      | 200                                                                                                       |
      When the worker's outbound egress is checked
      Then the check "worker:egress" passes
      And the summary of the check "worker:egress" mentions "eth0 (metric 100, via 192.0.2.1)"

    Scenario: A multi-homed worker whose primary default route is blackholed names the offending interface and metric
      Given these commands print:
        | command                                                                                                                                      | prints                                                                                                    |
        | /usr/sbin/ip -4 route show default                                                                                                           | default via 192.0.2.1 dev eth0 proto dhcp metric 100\ndefault via 198.51.100.1 dev wlan0 proto dhcp metric 600 |
        | curl --disable --silent --noproxy * --interface wlan0 --max-time 5 --head --output /dev/null --write-out %{http_code} https://1.1.1.1        | 301                                                                                                       |
      And the command "getent ahosts github.com" fails
      And the command "curl --disable --silent --noproxy * --max-time 5 --head --output /dev/null --write-out %{http_code} https://github.com" fails
      And the command "curl --disable --silent --noproxy * --interface eth0 --max-time 5 --head --output /dev/null --write-out %{http_code} https://1.1.1.1" fails
      When the worker's outbound egress is checked
      Then the check "worker:egress" fails
      And the summary of the check "worker:egress" mentions "WORKER_DEFAULT_ROUTE_BLACKHOLED"
      And the summary of the check "worker:egress" mentions "eth0 (metric 100, via 192.0.2.1)"
      And the summary of the check "worker:egress" mentions "wlan0 (metric 600)"
      And the remedy of the check "worker:egress" mentions "eth0 (metric 100)"
      And the remedy of the check "worker:egress" mentions "600"

    Scenario: A worker whose IP egress works but DNS resolution fails reports DNS failure
      Given these commands print:
        | command                                                                                                                     | prints                                               |
        | /usr/sbin/ip -4 route show default                                                                                          | default via 192.0.2.1 dev eth0 proto dhcp metric 100 |
        | curl --disable --silent --noproxy * --max-time 5 --head --output /dev/null --write-out %{http_code} https://1.1.1.1         | 301                                                  |
      And the command "getent ahosts github.com" fails
      And the command "curl --disable --silent --noproxy * --max-time 5 --head --output /dev/null --write-out %{http_code} https://github.com" fails
      When the worker's outbound egress is checked
      Then the check "worker:egress" fails
      And the summary of the check "worker:egress" mentions "WORKER_DNS_FAILED"
      And the remedy of the check "worker:egress" mentions "resolvectl status"

    Scenario: A worker with no working outbound route reports unreachable egress
      Given these commands print:
        | command                            | prints                                               |
        | /usr/sbin/ip -4 route show default | default via 192.0.2.1 dev eth0 proto dhcp metric 100 |
      And the command "getent ahosts github.com" fails
      And the command "curl --disable --silent --noproxy * --max-time 5 --head --output /dev/null --write-out %{http_code} https://github.com" fails
      And the command "curl --disable --silent --noproxy * --max-time 5 --head --output /dev/null --write-out %{http_code} https://1.1.1.1" fails
      When the worker's outbound egress is checked
      Then the check "worker:egress" fails
      And the summary of the check "worker:egress" mentions "WORKER_EGRESS_UNREACHABLE"

    Scenario: A worker with no IPv4 default route reports missing default route
      Given these commands print:
        | command                            | prints |
        | /usr/sbin/ip -4 route show default |        |
      When the worker's outbound egress is checked
      Then the check "worker:egress" fails
      And the summary of the check "worker:egress" mentions "WORKER_DEFAULT_ROUTE_MISSING"

  Rule: The recovery watchdog counts only when its script is there and its last run succeeded
    The unit runs a copy installed outside every revision, so pruning old
    revisions cannot leave it pointing at nothing. An active timer says when
    the watchdog runs, not that it works.

    Background:
      Given these commands print:
        | command                                                   | prints         |
        | systemctl --user is-active personal-worker-recovery.timer | active         |
        | test -r /usr/local/lib/personal-fleet/t3-health.sh        |                |
        | systemctl --user show personal-worker-recovery.service    | Result=success |

    Scenario: A watchdog whose last run succeeded passes
      When the worker's service recovery is checked
      Then the check "worker:service-recovery" passes

    Scenario: A watchdog whose last run failed fails
      Given the command "systemctl --user show personal-worker-recovery.service" prints "Result=exit-code"
      When the worker's service recovery is checked
      Then the check "worker:service-recovery" fails
      And the summary of the check "worker:service-recovery" mentions "WORKER_RECOVERY_LAST_RUN_FAILED (exit-code)"

    Scenario: A watchdog whose script is missing fails
      Given the command "test -r /usr/local/lib/personal-fleet/t3-health.sh" fails
      When the worker's service recovery is checked
      Then the check "worker:service-recovery" fails
      And the summary of the check "worker:service-recovery" mentions "WORKER_RECOVERY_SCRIPT_MISSING"

    Scenario: A watchdog whose timer is not active fails
      Given the command "systemctl --user is-active personal-worker-recovery.timer" fails
      When the worker's service recovery is checked
      Then the check "worker:service-recovery" fails
      And the summary of the check "worker:service-recovery" mentions "WORKER_RECOVERY_TIMER_INACTIVE"

  Rule: The first successful T3 response measures boot readiness
    The retained observation measures elapsed time since boot. The check
    also probes the current loopback API.

    Background:
      Given the command "curl --fail --silent --max-time 10 http://127.0.0.1:3773/.well-known/t3/environment" prints '{"environmentId":"env","serverVersion":"0.1.9"}'

    Scenario Outline: A ready T3 keeps its original boot time hours later
      Given the first successful T3 loopback probe was recorded at 30000 milliseconds after boot
      And these commands print:
        | command                                                                                      | prints    |
        | cat /proc/uptime                                                                             | 7230.0 80 |
        | systemctl --user show --property=ActiveEnterTimestampMonotonic --value t3code-desktop.service | <entered> |
      When the health of T3 is checked
      Then the check "worker:t3-health" passes
      And the summary of the check "worker:t3-health" mentions "first successful T3 loopback probe was 30 seconds after boot"

      Examples:
        | entered    |
        | 30000000   |
        | 7200000000 |

    Scenario: A T3 that first answers after the boot limit fails with the time
      Given the first successful T3 loopback probe was recorded at 370000 milliseconds after boot
      When the health of T3 is checked
      Then the check "worker:t3-health" fails
      And the summary of the check "worker:t3-health" mentions "T3_BOOT_SERVING_LATE: The first successful T3 loopback probe was 370 seconds after boot"

    Scenario: A worker upgraded during this boot can report current T3 health
      When the health of T3 is checked
      Then the check "worker:t3-health" passes
      And the summary of the check "worker:t3-health" mentions "Boot readiness was not measured."

    Scenario: A T3 that stops answering fails even after an early start
      Given the first successful T3 loopback probe was recorded at 30000 milliseconds after boot
      And the command "curl --fail --silent --max-time 10 http://127.0.0.1:3773/.well-known/t3/environment" fails
      When the health of T3 is checked
      Then the check "worker:t3-health" fails

  Rule: The running T3 is the release that is installed, and a restart that waits says for how long
    The running server is asked for its version, so no "t3" on the search
    path is needed. A release installed beside a running app is pending until
    the app restarts into it, which waits for its agent turns to end. A
    worker that always runs a turn would wait for ever, so the recovery timer
    applies the restart 24 hours after it was first deferred (the policy's
    t3RestartMaxDeferralHours), and the turns still running then end. Until
    then the check says how long the restart has waited and when that
    deadline falls; past it, the recovery timer has not done its work.

    Background:
      Given these commands print:
        | command | prints                                          |
        | curl    | {"serverVersion":"0.1.9-nightly.20261111.4501"} |
        | cat     | T3-Code-0.1.9-nightly.20261111.4501-amd64.deb   |
      And the command "cat /run/user/1000/personal-t3-restart-pending" fails

    Scenario: A T3 that runs the installed release passes
      When the release of the running T3 is checked
      Then the check "t3:running-version" passes
      And no "t3" command was run

    Scenario: A release installed without a restart is pending, and the check names the wait and the deadline
      Given the command "cat" prints "T3-Code-0.1.10-nightly.20261112.4600-amd64.deb"
      And a restart of T3 has been deferred for 2 hours
      When the release of the running T3 is checked
      Then the check "t3:running-version" warns
      And the summary of the check "t3:running-version" mentions "T3_RESTART_PENDING"
      And the remedy of the check "t3:running-version" mentions "The restart has waited 2h 0m for agent turns to end."
      And the remedy of the check "t3:running-version" mentions "at the latest in 22h 0m, 24 hours after it was first deferred: the turns still running then end."

    Scenario: A restart deferred for another reason is pending although the release is the installed one
      A staged policy, or an app that must return to loopback, waits for the
      same restart: the worker has not converged until it happens.
      Given a restart of T3 has been deferred for 5 hours
      When the release of the running T3 is checked
      Then the check "t3:running-version" warns
      And the summary of the check "t3:running-version" mentions "T3_RESTART_PENDING"
      And the remedy of the check "t3:running-version" mentions "The restart has waited 5h 0m for agent turns to end."

    Scenario: A restart still pending after its deadline fails
      The recovery timer applies it at the deadline; one that waits longer
      was not applied.
      Given the command "cat" prints "T3-Code-0.1.10-nightly.20261112.4600-amd64.deb"
      And a restart of T3 has been deferred for 25 hours
      When the release of the running T3 is checked
      Then the check "t3:running-version" fails
      And the summary of the check "t3:running-version" mentions "T3_RESTART_PENDING"
      And the remedy of the check "t3:running-version" mentions "The restart has waited 25h 0m, longer than the 24 hours a restart is deferred at most, and personal-worker-recovery has not applied it."

    Scenario: A server that does not say its version is not taken to run the installed one
      Given the command "curl" fails
      When the release of the running T3 is checked
      Then the check "t3:running-version" fails
      And the summary of the check "t3:running-version" mentions "T3_RUNNING_VERSION_UNKNOWN"

  Rule: A restart applied at the deadline is reported, since it ended agent turns
    T3 cannot be told to stop accepting turns, so a restart at the deadline
    ends the turns that still run. The recovery service logs each one as
    T3_RESTART_DEADLINE; the check counts those of the last 24 hours and
    reports no line of the journal.

    Scenario: A worker whose restarts all found it idle passes
      Given the command "journalctl" fails
      When the restarts of T3 at a deadline are checked
      Then the check "worker:t3-deadline-restarts" passes

    Scenario: A restart at the deadline in the last 24 hours warns, and names nothing the journal said
      Given the command "journalctl --user --quiet --unit=personal-worker-recovery.service" prints "T3_RESTART_DEADLINE: PRIVATE_SENTINEL"
      When the restarts of T3 at a deadline are checked
      Then the check "worker:t3-deadline-restarts" warns
      And the summary of the check "worker:t3-deadline-restarts" mentions "T3 was restarted once in the last 24 hours at the deadline of a pending restart, although agent turns ran: they ended."
      And nothing reported contains "PRIVATE_SENTINEL"

    Scenario: A journal that cannot be read is not taken to hold no restart
      Given the command "journalctl" fails with the error "No journal files were opened due to insufficient permissions."
      When the restarts of T3 at a deadline are checked
      Then the check "worker:t3-deadline-restarts" warns
      And the summary of the check "worker:t3-deadline-restarts" mentions "could not be read"

  Rule: A work-in-progress guard run that takes minutes or gigabytes is reported
    The guard ends each run with one JSON line holding its duration and peak
    memory. More than 300 seconds or 512 MiB in one run of the last 24 hours
    warns: such a run competes with T3 and the agents on a busy worker.

    Scenario: Runs that stayed small pass
      Given the guard logged runs of 4 seconds and 96 MiB, and of 5 seconds and 110 MiB
      When the runs of the work-in-progress guard are checked
      Then the check "worker:wip-guard" passes

    Scenario: A run that held gigabytes warns
      Given the guard logged runs of 4 seconds and 96 MiB, and of 260 seconds and 11600 MiB
      When the runs of the work-in-progress guard are checked
      Then the check "worker:wip-guard" warns
      And the summary of the check "worker:wip-guard" mentions "WIP_GUARD_HEAVY: of 2 runs"

    Scenario: A journal that cannot be read is not taken to hold no run
      Given the command "journalctl" fails with the error "No journal files were opened due to insufficient permissions."
      When the runs of the work-in-progress guard are checked
      Then the check "worker:wip-guard" warns
      And the summary of the check "worker:wip-guard" mentions "could not be read"

  Rule: A tool killed for memory inside an agent scope is reported
    The machine may have memory left while one scope reached its cap. The
    kernel's OOM lines about a memory cgroup name the scope and the program
    killed, and only the program name is reported.

    Scenario: No kill inside an agent scope passes, although another group was killed
      Given the kernel killed "" inside agent scopes and "cc1" elsewhere
      When the memory kills inside agent scopes are checked
      Then the check "worker:agent-oom" passes

    Scenario: Kills inside agent scopes warn and name the programs
      Given the kernel killed "tsc,tsc,turbo" inside agent scopes and "cc1" elsewhere
      When the memory kills inside agent scopes are checked
      Then the check "worker:agent-oom" warns
      And the summary of the check "worker:agent-oom" mentions "AGENT_OOM_KILLS: the kernel killed 3 processes inside agent scopes in the last 24 hours (tsc: 2, turbo: 1)"
      And the remedy of the check "worker:agent-oom" mentions "homelab-heavy"

    Scenario: A journal that cannot be read is not taken to hold no kill
      Given the command "sudo -n journalctl" fails with the error "access denied"
      When the memory kills inside agent scopes are checked
      Then the check "worker:agent-oom" warns
      And the summary of the check "worker:agent-oom" mentions "could not be read"

  Rule: A T3 that is restarted again and again is reported although it answers now
    Each restart leaves a server that answers, so every other check passes.
    The watchdog logs what it decided; the check counts the restarts for
    unresponsiveness of the last 24 hours (at most 3 are expected) and the
    probes that took more than 1000 ms (at most 5% of at least 60).

    Scenario: A worker that restarted T3 twice and answers fast passes
      Given the watchdog of T3 logged 2 restarts for unresponsiveness, with the newest snapshot "/home/dev/.local/state/personal/t3-hangs/20261201T035400Z", and 0 slow probes among 100 in the last 24 hours
      When the stability of T3 is checked
      Then the check "worker:t3-stability" passes
      And the summary of the check "worker:t3-stability" mentions "restarted T3 2 times"

    Scenario: Four restarts in a day fail the check, with the count and the snapshots
      Given the watchdog of T3 logged 4 restarts for unresponsiveness, with the newest snapshot "/home/dev/.local/state/personal/t3-hangs/20261201T035400Z", and 0 slow probes among 100 in the last 24 hours
      When the stability of T3 is checked
      Then the check "worker:t3-stability" fails
      And the summary of the check "worker:t3-stability" mentions "T3_RESTARTS_FREQUENT: the watchdog restarted T3 4 times in the last 24 hours"
      And the remedy of the check "worker:t3-stability" mentions "/home/dev/.local/state/personal/t3-hangs/20261201T035400Z"

    Scenario: A T3 that answers but slowly fails the check
      Given the watchdog of T3 logged 0 restarts for unresponsiveness, with the newest snapshot "none", and 10 slow probes among 100 in the last 24 hours
      When the stability of T3 is checked
      Then the check "worker:t3-stability" fails
      And the summary of the check "worker:t3-stability" mentions "T3_API_SLOW: 10 of the last 100 answers"

    Scenario: The health check names the newest snapshot of a hang
      Given the watchdog of T3 logged 2 restarts for unresponsiveness, with the newest snapshot "/home/dev/.local/state/personal/t3-hangs/20261201T035400Z", and 0 slow probes among 0 in the last 24 hours
      When the evidence of hangs of T3 is read
      Then the evidence says "restarted T3 2 times in the last 24 hours; the newest snapshot of why is /home/dev/.local/state/personal/t3-hangs/20261201T035400Z"

    Scenario: A watchdog that has logged nothing yet passes
      Given the command "tail -n" fails with the error "tail: cannot open '/home/dev/.local/state/personal/t3-watchdog.ndjson' for reading: No such file or directory"
      When the stability of T3 is checked
      Then the check "worker:t3-stability" passes

  Rule: The homelab launcher is looked for, and nothing a command printed is reported

    Scenario: A launcher that is there passes, after one command that only reads
      Given every command prints "PRIVATE_SENTINEL"
      When the public homelab launcher is checked
      Then the check "workstation:configuration" passes
      And exactly 1 command was run
      And only "test" commands were run
      And nothing reported contains "PRIVATE_SENTINEL"

    Scenario: A launcher that is missing fails
      Given every command fails, printing "PRIVATE_SENTINEL"
      When the public homelab launcher is checked
      Then the check "workstation:configuration" fails
      And nothing reported contains "PRIVATE_SENTINEL"

  Rule: A failed service check names what was observed

    Scenario: A service with no unit file is reported as not installed
      When systemd shows the service "beszel-agent" as:
        """
        ActiveState=inactive
        UnitFileState=
        Restart=no
        """
      Then the service is reported as "SERVICE_NOT_INSTALLED beszel-agent.service (inactive, unit file missing, restart no)"

    Scenario: A service that failed is reported as not running
      When systemd shows the service "beszel-agent" as:
        """
        ActiveState=failed
        UnitFileState=enabled
        Restart=always
        """
      Then the report of the service starts with "SERVICE_NOT_RUNNING"
