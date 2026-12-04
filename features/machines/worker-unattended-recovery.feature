Feature: An unattended Ubuntu worker recovers without physical console access
  A worker that is plugged in must remain reachable and maintainable over SSH
  without anyone at a keyboard. Kernel panics, lockups and PID 1 hangs reboot
  automatically, GRUB never blocks at a boot menu or interactive fsck shell,
  SSH and Tailscale are protected from the OOM killer, and a connectivity
  watchdog restarts wedged networking or reboots after a prolonged outage.

  Rule: The unattended recovery check passes only when every layer is present

    Background:
      Given these commands answer:
        | command                                                                           | answer                                                                                                     |
        | /usr/sbin/sysctl -n kernel.panic kernel.panic_on_oops kernel.softlockup_panic     | prints 10\n1\n1                                                                                            |
        | cat /etc/systemd/system.conf.d/60-personal-fleet.conf                             | prints [Manager]\nRuntimeWatchdogSec=60s\nRebootWatchdogSec=5min                                           |
        | test -f /etc/default/grub                                                         | succeeds                                                                                                   |
        | cat /etc/default/grub.d/60-personal-fleet.cfg                                     | prints GRUB_TIMEOUT=3\nGRUB_RECORDFAIL_TIMEOUT=3\nGRUB_CMDLINE_LINUX="$GRUB_CMDLINE_LINUX fsck.repair=yes" |
        | systemctl is-active personal-fleet-connectivity-watchdog.timer                    | prints active                                                                                              |
        | test -r /usr/local/lib/personal-fleet/connectivity-watchdog.py                    | succeeds                                                                                                   |
        | systemctl show ssh.service --property=OOMScoreAdjust --value                      | prints -1000                                                                                               |
        | systemctl show tailscaled.service --property=OOMScoreAdjust --value               | prints -1000                                                                                               |

    Scenario: A fully configured worker passes unattended recovery verification
      When the unattended recovery of the worker is checked
      Then the check passes

    Scenario: A worker without GRUB still passes when the other recovery layers are present
      Given the command "test -f /etc/default/grub" fails
      When the unattended recovery of the worker is checked
      Then the check passes

    Scenario Outline: Missing <layer> fails unattended recovery naming <finding>
      Given the command "<command>" <answer>
      When the unattended recovery of the worker is checked
      Then the check fails
      And the summary of the check contains "UNATTENDED_RECOVERY_INCOMPLETE"
      And the summary of the check contains "<finding>"

      Examples:
        | layer                 | command                                                                       | answer        | finding                   |
        | kernel panic reboot   | /usr/sbin/sysctl -n kernel.panic kernel.panic_on_oops kernel.softlockup_panic | prints 0\n0\n0 | kernel-panic-recovery     |
        | systemd watchdog      | cat /etc/systemd/system.conf.d/60-personal-fleet.conf                         | fails         | systemd-watchdog          |
        | GRUB unattended boot  | cat /etc/default/grub.d/60-personal-fleet.cfg                                 | fails         | grub-unattended-boot      |
        | connectivity watchdog | systemctl is-active personal-fleet-connectivity-watchdog.timer                | fails         | connectivity-watchdog     |
        | ssh OOM protection    | systemctl show ssh.service --property=OOMScoreAdjust --value                  | prints 0      | oom-protection-ssh        |
        | tailscaled OOM guard  | systemctl show tailscaled.service --property=OOMScoreAdjust --value           | prints 0      | oom-protection-tailscaled |

  Rule: The connectivity watchdog self-heals wedged networking without reboot loops

    Scenario: An online worker clears any prior outage and takes no action
      Given a connectivity watchdog state from 20 minutes ago
      And Tailscale reports BackendState "Running" and Online true
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog takes no recovery action

    Scenario: An unauthenticated worker is never restarted or rebooted
      Given a connectivity watchdog state from 45 minutes ago
      And Tailscale reports BackendState "NeedsLogin" and Online false
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog takes no recovery action

    Scenario: A worker offline for 5 minutes restarts tailscaled and its network manager when no default route exists
      Given a connectivity watchdog state from 6 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      And the worker has no default route
      When the connectivity watchdog runs with uptime 120 minutes
      Then the connectivity watchdog restarts "NetworkManager.service"
      And the connectivity watchdog restarts "tailscaled.service"
      And the connectivity watchdog does not reboot

    Scenario: A worker offline for 30 minutes with low uptime defers reboot to avoid a reboot loop
      Given a connectivity watchdog state from 35 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      When the connectivity watchdog runs with uptime 20 minutes
      Then the connectivity watchdog does not reboot

    Scenario: A worker offline for 30 minutes with sufficient uptime reboots to recover wedged hardware
      Given a connectivity watchdog state from 35 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      When the connectivity watchdog runs with uptime 90 minutes
      Then the connectivity watchdog reboots the worker

    Scenario: A container offline for 30 minutes does not attempt to reboot its host
      Given a connectivity watchdog state from 35 minutes ago
      And Tailscale reports BackendState "Running" and Online false
      And the worker runs inside a container
      When the connectivity watchdog runs with uptime 90 minutes
      Then the connectivity watchdog does not reboot
