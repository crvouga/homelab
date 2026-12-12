Feature: A worker's memory and disk guards are measured where they run
  What is measured is the running system, not the files Ansible wrote:
  systemd-oomd, the disk guard and the disk GC timer are running, user
  workloads are capped below physical memory, T3 agents have a limit each, swap is active, free disk is
  above the guard's floor and /tmp can be written to. The floor is 3% of the
  filesystem, never under 1024 MiB or over 3072 MiB (`sizing` in the Ubuntu
  policy).

  Background:
    Given the command "sudo -n journalctl …--dmesg…" succeeds
    And these commands answer:
      | command                                                          | answer                                                                 |
      | systemctl is-active personal-fleet-pressure-guard.service        | prints active\n                                                        |
      | systemctl is-active systemd-oomd.service                         | prints active\n                                                        |
      | systemctl is-active personal-fleet-disk-guard.service            | prints active\n                                                        |
      | systemctl is-active personal-fleet-disk-gc.timer                 | prints active\n                                                        |
      | systemctl is-active personal-fleet-agent-limits.path | prints active |
      | systemctl is-active personal-fleet-worktree-reaper.timer | prints active |
      | systemctl show personal-fleet-pressure-guard.service --property=ExecStart --value | prints { path=/usr/bin/python3 ; argv[]=/usr/bin/python3 -I -B /usr/local/lib/personal-fleet-pressure-guard.py --threshold 50 ; } |
      | systemctl show personal-fleet-worktree-reaper.service --property=Result --value | prints success |
      | systemctl is-enabled personal-fleet-disk-gc.timer | prints enabled |
      | busctl get-property … LastTriggerUSec | prints t 100000000000 |
      | date +%s | prints 100900 |
      | systemctl show personal-fleet-disk-gc.service --property=Result --value | prints success |
      | systemctl show --property=MemoryMax -- personal-fleet-disk-gc.service | prints MemoryMax=2147483648 |
      | cat /proc/uptime | prints 30000.0 5000.0 |
      | systemctl show --property=MemoryMax -- user.slice                | prints MemoryMax=7516192768\n                                         |
      | systemctl show --property=ManagedOOMSwap -- -.slice              | prints ManagedOOMSwap=kill\n                                           |
      | systemctl show --property=ManagedOOMMemoryPressure -- user@….service | prints ManagedOOMMemoryPressure=auto |
      | test -f /etc/systemd/user/t3code-.scope.d/60-personal-fleet.conf | succeeds                                                               |
      | test -f /etc/systemd/user/t3code-codex-.scope.d/60-personal-fleet.conf | succeeds |
      | test -f /usr/local/lib/personal-fleet-agent-tool/agent-tool.bash | succeeds |
      | test -f /usr/local/lib/personal-fleet-agent-tool/agent-tool.py | succeeds |
      | test -f /usr/local/lib/personal-fleet-agent-tool/agent-tool-policy.json | succeeds |
      | systemctl --user show t3code-codex-*.scope … | prints MemoryMax=infinity\nMemoryMin=1073741824 |
      | systemctl --user show t3code-*.scope … | prints Id=t3code-claude-fixture.scope\nMemoryHigh=1889785610\nMemoryMax=2576980377\nMemorySwapMax=2147483648\n\nId=t3code-codex-fixture.scope\nMemoryHigh=1889785610\nMemoryMax=infinity\nMemorySwapMax=infinity |
      | systemctl --user show app-t3code-agents.slice …                    | prints LoadState=loaded\nMemoryHigh=6184501248\nMemoryMax=6871318528\nMemorySwapMax=8589934592\nTasksMax=16384\nCPUWeight=50\nIOWeight=50\nManagedOOMMemoryPressure=auto |
      | systemctl --user show app.slice --property=MemorySwapMax --value | prints 8589934592 |
      | systemctl --user show --property=TasksMax app-t3code.slice | prints TasksMax=infinity |
      | systemctl show --property=TasksMax -- user-….slice | prints TasksMax=65536 |
      | systemctl --user show --property=MemoryHigh,MemoryMax,MemorySwapMax,TasksMax app-t3code-agents-*.slice | prints MemoryHigh=6012534784\nMemoryMax=6699352064\nMemorySwapMax=8589934592\nTasksMax=16384 |
      | sudo -n journalctl …--unit=systemd-oomd.service… | succeeds |
      | systemctl --user show app-t3code-agents-*.slice … | prints auto |
      | cat /proc/meminfo                                                | prints MemTotal: 8388608 kB |
      | cat /proc/swaps                                                  | prints Filename Type Size Used Priority\n/dev/zram0 partition 2097152 0 100\n/swap.img file 8388604 0 -2\n |
      | cat /proc/sys/vm/swappiness /proc/sys/vm/page-cluster | prints 180\n0 |
      | df --output=avail,size -B1 /                                     | prints Avail Size\n107374182400 536870912000\n                         |
      | df --output=avail,size -B1 /home/fixture                         | prints Avail Size\n107374182400 536870912000\n                         |
      | sh -c …mktemp /tmp/personal-fleet-probe.XXXXXX…                  | succeeds                                                               |
      | cat /var/lib/personal-fleet-disk-gc/report.json                  | fails                                                                  |

  Scenario: Past I/O and memory stops remain visible after pressure clears
    Given the command "sudo -n journalctl …" prints:
      """
      {"event":"agent_pressure","reason":"cpu","dry_run":false}
      {"event":"agent_pressure","reason":"io","dry_run":false}
      {"event":"agent_pressure","reason":"memory","dry_run":false}
      {"event":"agent_pressure","dry_run":false}
      {"event":"agent_pressure","reason":"io","dry_run":true}
      {"event":"agent_pressure"}
      """
    And the command "test -e /run/personal-fleet-pressure-guard/active" fails
    When the worker pressure interventions are inspected
    Then the check warns
    And the summary of the check is "In the last 24 hours the pressure guard stopped 4 workloads (CPU: 1, I/O: 1, memory: 1, unknown cause: 1). Dry runs: 1. Unclassified historical records: 1. The sustained-pressure marker is absent. systemd-oomd agent kills: 0. Kernel shared-provider OOM kills: 0."
    And the remedy of the check contains "Inspect current CPU, I/O and memory stalls"

  Scenario: An oomd kill warns without exposing journal contents
    Given the command "sudo -n journalctl …--unit=systemd-oomd.service…" prints:
      """
      Killed /user.slice/app-t3code-agents.slice/app-t3code-agents-fixture.slice/t3code-agent.scope due to memory pressure
      Killed /unrelated.slice due to swap
      """
    And the command "sudo -n journalctl …--unit=personal-fleet-pressure-guard.service…" succeeds
    And the command "test -e /run/personal-fleet-pressure-guard/active" fails
    When the worker pressure interventions are inspected
    Then the check warns
    And the summary of the check is "In the last 24 hours the pressure guard stopped 0 workloads (CPU: 0, I/O: 0, memory: 0, unknown cause: 0). Dry runs: 0. Unclassified historical records: 0. The sustained-pressure marker is absent. systemd-oomd agent kills: 1. Kernel shared-provider OOM kills: 0."
    And the remedy of the check contains "before retrying a session"

  Scenario: An unreadable oomd journal cannot prove no kills
    Given the command "sudo -n journalctl …--unit=systemd-oomd.service…" fails saying access denied
    And the command "sudo -n journalctl …--unit=personal-fleet-pressure-guard.service…" succeeds
    And the command "test -e /run/personal-fleet-pressure-guard/active" fails
    When the worker pressure interventions are inspected
    Then the check warns
    And the summary of the check is "In the last 24 hours the pressure guard stopped 0 workloads (CPU: 0, I/O: 0, memory: 0, unknown cause: 0). Dry runs: 0. Unclassified historical records: 0. The sustained-pressure marker is absent. systemd-oomd agent kills: unavailable. Kernel shared-provider OOM kills: 0."

  Scenario: Kernel OOM kills of a shared provider warn even after pressure clears
    Given the command "sudo -n journalctl …--dmesg…" prints:
      """
      oom-kill:constraint=CONSTRAINT_MEMCG,task_memcg=/app-t3code-agents.slice/t3code-codex-fixture.scope,task=codex,pid=42
      oom-kill:constraint=CONSTRAINT_MEMCG,task_memcg=/unrelated.scope,task=codex,pid=99
      """
    And the command "sudo -n journalctl …--unit=systemd-oomd.service…" succeeds
    And the command "sudo -n journalctl …--unit=personal-fleet-pressure-guard.service…" succeeds
    And the command "test -e /run/personal-fleet-pressure-guard/active" fails
    When the worker pressure interventions are inspected
    Then the check warns
    And the summary of the check is "In the last 24 hours the pressure guard stopped 0 workloads (CPU: 0, I/O: 0, memory: 0, unknown cause: 0). Dry runs: 0. Unclassified historical records: 0. The sustained-pressure marker is absent. systemd-oomd agent kills: 0. Kernel shared-provider OOM kills: 1."

  Scenario: A 32 GB worker begins agent reclaim at 25% of memory
    Claude scopes that run a full development stack reclaimed without end at
    the line that suits a small worker, so the line follows the size of the
    worker. The hard cap is 30% and the swap cap 2 GiB on every size, and the
    shared provider keeps its own cap.
    Given these commands answer:
      | command | answer |
      | cat /proc/meminfo | prints MemTotal: 33554432 kB |
      | systemctl --user show app-t3code-agents.slice … | prints LoadState=loaded\nMemoryHigh=24738004992\nMemoryMax=27487371264\nMemorySwapMax=8589934592\nTasksMax=16384\nCPUWeight=50\nIOWeight=50\nManagedOOMMemoryPressure=auto |
      | systemctl --user show --property=MemoryHigh,MemoryMax,MemorySwapMax,TasksMax app-t3code-agents-*.slice | prints MemoryHigh=24051187712\nMemoryMax=26800553984\nMemorySwapMax=8589934592\nTasksMax=16384 |
      | systemctl --user show t3code-*.scope … | prints Id=t3code-claude-fixture.scope\nMemoryHigh=8589934592\nMemoryMax=10307921510\nMemorySwapMax=2147483648\n\nId=t3code-codex-fixture.scope\nMemoryHigh=8589934592\nMemoryMax=infinity\nMemorySwapMax=infinity |
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the check passes

  Scenario: A 64 GB worker begins agent reclaim at 28% of memory
    Given these commands answer:
      | command | answer |
      | cat /proc/meminfo | prints MemTotal: 67108864 kB |
      | systemctl --user show app-t3code-agents.slice … | prints LoadState=loaded\nMemoryHigh=49477058560\nMemoryMax=54974742528\nMemorySwapMax=8589934592\nTasksMax=16384\nCPUWeight=50\nIOWeight=50\nManagedOOMMemoryPressure=auto |
      | systemctl --user show --property=MemoryHigh,MemoryMax,MemorySwapMax,TasksMax app-t3code-agents-*.slice | prints MemoryHigh=48103424000\nMemoryMax=53601107968\nMemorySwapMax=8589934592\nTasksMax=16384 |
      | systemctl --user show t3code-*.scope … | prints Id=t3code-claude-fixture.scope\nMemoryHigh=19241453486\nMemoryMax=20615843020\nMemorySwapMax=2147483648 |
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the check passes

  Scenario: A scope still on the line of a smaller worker is found with its measured value
    A scope created before the drop-in changed, or one a local drop-in or a
    systemctl set-property still overrides, keeps the old line until the
    override is removed and the user manager reloads.
    Given these commands answer:
      | command | answer |
      | cat /proc/meminfo | prints MemTotal: 67108864 kB |
      | systemctl --user show app-t3code-agents.slice … | prints LoadState=loaded\nMemoryHigh=49477058560\nMemoryMax=54974742528\nMemorySwapMax=8589934592\nTasksMax=16384\nCPUWeight=50\nIOWeight=50\nManagedOOMMemoryPressure=auto |
      | systemctl --user show --property=MemoryHigh,MemoryMax,MemorySwapMax,TasksMax app-t3code-agents-*.slice | prints MemoryHigh=48103424000\nMemoryMax=53601107968\nMemorySwapMax=8589934592\nTasksMax=16384 |
      | systemctl --user show t3code-*.scope … | prints Id=t3code-claude-fixture.scope\nMemoryHigh=15032385536\nMemoryMax=20615843020\nMemorySwapMax=2147483648 |
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the summary of the check is "AGENT_LIMIT_OVERRIDDEN"
    And the resource remedy includes "Agent scope t3code-claude-fixture.scope MemoryHigh expected 28% (19241453486), observed 15032385536"

  Scenario: A raised hard cap on a scope is found
    Given the command "systemctl --user show t3code-*.scope …" prints Id=t3code-claude-fixture.scope\nMemoryHigh=1889785610\nMemoryMax=infinity\nMemorySwapMax=2147483648
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the summary of the check is "AGENT_LIMIT_OVERRIDDEN"
    And the resource remedy includes "Agent scope t3code-claude-fixture.scope MemoryMax expected 30% (2576980377), observed infinity"

  Scenario: A stale provider limit identifies the property and its measured value
    Given the command "systemctl --user show t3code-codex-*.scope …" prints MemoryMax=9192091648
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the summary of the check is "AGENT_LIMIT_OVERRIDDEN"
    And the resource remedy includes "Shared provider scope MemoryMax expected infinity, observed 9192091648"

  Scenario: A guarded worker with headroom passes
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the check passes

  Scenario Outline: <what is wrong> fails the worker
    Free space under the floor fails even when every guard runs: the disk GC
    has already removed idle build output and caches, so what is left is work
    a person must decide about. An exhausted /tmp quota fails even when the filesystem reports free
    space: /tmp is held in memory with a quota for each user, which only a real
    write of 1 MiB shows.
    Given the command "<command>" <answer>
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the summary of the check is "<summary>"

    Examples:
      | what is wrong              | command                                               | answer                                    | summary                 |
      | User-service pressure killing | systemctl show --property=ManagedOOMMemoryPressure -- user@….service | prints ManagedOOMMemoryPressure=kill | AGENT_PRESSURE_KILL_ENABLED |
      | Thread pressure killing | systemctl --user show app-t3code-agents-*.slice … | prints auto\nkill | AGENT_PRESSURE_KILL_ENABLED |
      | Aggregate pressure killing | systemctl --user show app-t3code-agents.slice … | prints LoadState=loaded\nManagedOOMMemoryPressure=kill | AGENT_PRESSURE_KILL_ENABLED |
      | A missing agent slice | systemctl --user show app-t3code-agents.slice … | prints LoadState=not-found | AGENT_SLICE_MISSING |
      | Agent scope limits that cannot be read | systemctl --user show t3code-*.scope … | fails | AGENT_LIMIT_OVERRIDDEN |
      | A stale shared provider cap | systemctl --user show t3code-codex-*.scope … | prints MemoryMax=9192091648\nMemoryMin=0 | AGENT_LIMIT_OVERRIDDEN |
      | An overridden agent cap | systemctl --user show app-t3code-agents.slice … | prints LoadState=loaded\nMemoryMax=infinity\nManagedOOMMemoryPressure=auto | AGENT_LIMIT_OVERRIDDEN |
      | A T3 slice with too few tasks | systemctl --user show --property=TasksMax app-t3code.slice | prints TasksMax=4096 | AGENT_LIMIT_OVERRIDDEN |
      | A per-user task cap below the agent budget | systemctl show --property=TasksMax -- user-….slice | prints TasksMax=8192 | AGENT_LIMIT_OVERRIDDEN |
      | A thread slice still on the old high-water mark | systemctl --user show --property=MemoryHigh,MemoryMax,MemorySwapMax,TasksMax app-t3code-agents-*.slice | prints MemoryHigh=4981784576\nMemoryMax=6699352064\nMemorySwapMax=8589934592\nTasksMax=16384 | AGENT_LIMIT_OVERRIDDEN |
      | A thread slice still on the old swap cap | systemctl --user show --property=MemoryHigh,MemoryMax,MemorySwapMax,TasksMax app-t3code-agents-*.slice | prints MemoryHigh=6012534784\nMemoryMax=6699352064\nMemorySwapMax=4294967296\nTasksMax=16384 | AGENT_LIMIT_OVERRIDDEN |
      | An application slice still on the old swap cap | systemctl --user show app.slice --property=MemorySwapMax --value | prints 4294967296 | AGENT_LIMIT_OVERRIDDEN |
      | A stale collector budget | systemctl show --property=MemoryMax -- personal-fleet-disk-gc.service | prints MemoryMax=536870912 | DISK_GC_MEMORY_POLICY_STALE |
      | A disk GC that stopped running | date +%s | prints 200000 | DISK_GC_RUN_STALE |
      | A disabled disk GC timer | systemctl is-enabled personal-fleet-disk-gc.timer | prints disabled | DISK_GC_TIMER_MISSING |
      | A stopped runtime limit watcher | systemctl is-active personal-fleet-agent-limits.path | prints inactive | AGENT_LIMIT_OVERRIDDEN |
      | A stopped worktree reaper timer | systemctl is-active personal-fleet-worktree-reaper.timer | prints inactive | WORKTREE_REAPER_INACTIVE |
      | Worktree cleanup failed | systemctl show personal-fleet-worktree-reaper.service --property=Result --value | prints exit-code | WORKTREE_REAPER_FAILED |
      | A stopped disk guard       | systemctl is-active personal-fleet-disk-guard.service | fails printing failed\n                   | DISK_GUARD_INACTIVE |
      | A pressure guard left in dry-run | systemctl show personal-fleet-pressure-guard.service --property=ExecStart --value | prints { path=/usr/bin/python3 ; argv[]=/usr/bin/python3 -I -B /usr/local/lib/personal-fleet-pressure-guard.py --threshold 50 --dry-run ; } | PRESSURE_GUARD_DRY_RUN |
      | A stopped disk GC timer    | systemctl is-active personal-fleet-disk-gc.timer      | fails printing inactive\n                 | DISK_GC_TIMER_MISSING |
      | A user cap with no host reserve | systemctl show --property=MemoryMax -- user.slice | prints MemoryMax=8589934592 | MEMORY_RESERVE_MISSING |
      | Uncapped user memory       | systemctl show --property=MemoryMax -- user.slice     | prints MemoryMax=infinity\n               | MEMORY_RESERVE_MISSING  |
      | Disk swap without zram | cat /proc/swaps | prints Filename Type Size Used Priority\n/swap.img file 8388604 0 -2 | ZRAM_PRIORITY_MISMATCH |
      | Wrong reclaim tuning | cat /proc/sys/vm/swappiness /proc/sys/vm/page-cluster | prints 60\n3 | ZRAM_RECLAIM_MISMATCH |
      | No swap                    | cat /proc/swaps                                       | prints Filename Type Size Used Priority\n | SWAP_MISSING            |
      | Free space under the floor | df --output=avail,size -B1 …                          | prints Avail Size\n2147483648 536870912000\n | DISK_FREE_BELOW_FLOOR |
      | An exhausted /tmp quota    | sh -c …mktemp /tmp/personal-fleet-probe.XXXXXX…       | fails                                     | TMP_QUOTA_EXHAUSTED     |

  Scenario Outline: On a <disk> disk the floor is <floor> MiB, so <free> MiB free <verdict>
    Given the command "df --output=avail,size -B1 …" prints Avail Size\n<free bytes> <size bytes>\n
    When the resource safety of the worker whose home is "/home/fixture" is measured
    Then the check <verdict>

    Examples:
      | disk    | floor | free | free bytes | size bytes   | verdict |
      | 40 GiB  | 1228  | 1536 | 1610612736 | 42949672960  | passes  |
      | 40 GiB  | 1228  | 1024 | 1073741824 | 42949672960  | fails   |
      | 500 GiB | 3072  | 2048 | 2147483648 | 536870912000 | fails   |

  Scenario Outline: The listener's actual cgroup provides its reserve
    Given these commands answer:
      | command                                    | answer                       |
      | ss -Hltnp sport = 3773                     | prints users:(("t3",pid=42)) |
      | cat /proc/42/cgroup                        | prints 0::/app.scope         |
      | cat /sys/fs/cgroup/app.scope/cpu.weight    | prints <cpu>                 |
      | cat /sys/fs/cgroup/app.scope/io.weight     | prints default 1000          |
      | cat /sys/fs/cgroup/app.scope/memory.low    | prints 1610612736            |
    When the protection of the T3 listener on port 3773 is measured
    Then the check <verdict>

    Examples:
      | cpu  | verdict |
      | 1000 | passes  |
      | 100  | fails   |

  Scenario: An unprotected listener is repaired by converge without restarting T3
    A drop-in converge writes for the unit T3 serves from reaches the
    running unit when the user manager is reloaded, so the remedy does not
    wait for T3 to restart.
    Given these commands answer:
      | command                                    | answer                       |
      | ss -Hltnp sport = 3773                     | prints users:(("t3",pid=42)) |
      | cat /proc/42/cgroup                        | prints 0::/app.scope         |
      | cat /sys/fs/cgroup/app.scope/cpu.weight    | prints 100                   |
      | cat /sys/fs/cgroup/app.scope/io.weight     | prints default 100           |
      | cat /sys/fs/cgroup/app.scope/memory.low    | prints 0                     |
    When the protection of the T3 listener on port 3773 is measured
    Then the check fails
    And the summary of the check is "T3_PROTECTION_ESCAPED cpu io memory"
    And the remedy of the check contains "applies it to the running T3 without a restart"
    And the remedy of the check does not contain "--maintenance-reboot"

  Rule: An io reserve that waits for the user manager says so, and only warns
    Ubuntu hands the user manager cpu, memory and pids only. converge
    declares io for it, and the manager's own controllers list io as soon as
    that is loaded; but the running manager hands down only what it found
    when it started, so it takes io on its next start, which in practice is
    the worker's next reboot. Until then the listener's cgroup has no
    io.weight, although T3 never left its unit and has its CPU and memory
    reserve. Restarting T3 does not change that, and the reboot that is
    pending settles it, so it warns.

    Background:
      Given the T3 listener on port 3773 runs in "app.slice/app-com.t3tools.T3Code-41.scope" under the user manager of user 1000, where:
        | file       | answer            |
        | cpu.weight | prints 1000       |
        | io.weight  | fails             |
        | memory.low | prints 1610612736 |

    Scenario: A user manager that was delegated io but does not hand it down names the reserve it lacks and asks for a reboot
      Given the user manager of user 1000 was delegated cpu io memory pids
      And the user manager of user 1000 hands down cpu memory pids
      When the protection of the T3 listener on port 3773 is measured
      Then the check warns
      And the summary of the check is "T3_PROTECTION_ESCAPED io"
      And the remedy of the check contains "--maintenance-reboot"
      And the remedy of the check contains "Restarting T3 does not change it"
      And the remedy of the check does not contain "without a restart"

    Scenario: A user manager whose handed-down controllers cannot be read is taken to lack io
      Given reading what the user manager of user 1000 hands down fails
      When the protection of the T3 listener on port 3773 is measured
      Then the check warns
      And the summary of the check is "T3_PROTECTION_ESCAPED io"
      And the remedy of the check contains "--maintenance-reboot"

    Scenario: With io handed down by the user manager, a missing io reserve is for converge to declare
      A reboot would change nothing: the user manager hands io down and the
      unit T3 serves from was not given its weight.
      Given the user manager of user 1000 hands down cpu io memory pids
      When the protection of the T3 listener on port 3773 is measured
      Then the check fails
      And the summary of the check is "T3_PROTECTION_ESCAPED io"
      And the remedy of the check contains "Run homelab converge on this worker"
      And the remedy of the check does not contain "--maintenance-reboot"

  Rule: A listener that is not there has no reserve to measure
    While T3 is stopped or restarting nothing listens on its port. That is
    not a listener that left its unit, and it is not reported as one.

    Scenario Outline: <what happens> leaves the protection unobserved
      Given the command "ss -Hltnp sport = 3773" <answer>
      And the command "cat /proc/42/cgroup" fails
      When the protection of the T3 listener on port 3773 is measured
      Then the check fails
      And the summary of the check is "T3_PROTECTION_UNOBSERVED"
      And the remedy of the check contains "T3 is stopped or restarting"

      Examples:
        | what happens                              | answer                       |
        | Nothing listening on the T3 port          | succeeds                     |
        | Sockets that cannot be listed             | fails                        |
        | A listener that ends while it is measured | prints users:(("t3",pid=42)) |

  Scenario Outline: The desktop renderer subgroup warns above its memory budget
    Given these commands answer:
      | command                                                 | answer |
      | systemctl --user show t3code-desktop.service --property=ControlGroup --value | prints /app.slice/t3code-desktop.service |
      | cat /sys/fs/cgroup/app.slice/t3code-desktop.service/renderers/memory.current | prints <used> |
      | cat /sys/fs/cgroup/app.slice/t3code-desktop.service/renderers/memory.high | prints 6442450944 |
      | cat /sys/fs/cgroup/app.slice/t3code-desktop.service/renderers/memory.max | prints 8589934592 |
    When the desktop renderer budget is measured
    Then the check <verdict>

    Examples:
      | used       | verdict |
      | 4000000000 | passes  |
      | 7000000000 | warns   |

  Rule: The worker reports what its last disk GC run reclaimed and what its disks hold

    Scenario Outline: A worker whose disk GC report <says> <verdict>
      The collector leaves the report after each run (resourceSafety.diskGcReport).
      Given the command "cat /var/lib/personal-fleet-disk-gc/report.json" <answer>
      When what the last disk GC run of the worker reported is read at 100900
      Then the summary of the check is "<summary>"

      Examples:
        | says                                       | verdict           | answer | summary |
        | names its last run                         | passes            | prints {"version":1,"finished":100000,"disposable":true,"reclaimedMiB":2048,"categoriesMiB":{"worktrees":2048},"worktreesMiB":10240,"storesMiB":5120,"toolsMiB":11264,"hardlinkedPercent":40,"sameFilesystem":true} | The disk GC (disposable storage) last ran 15 min ago and reclaimed 2048 MiB (worktrees 2048); worktrees hold 10.0 GiB, package stores 5.0 GiB, tool installs 11.0 GiB; 40% of the worktrees' and stores' bytes are hardlinked. |
        | finds a store on another filesystem        | warns             | prints {"version":1,"finished":100000,"disposable":false,"reclaimedMiB":0,"categoriesMiB":{},"worktreesMiB":0,"storesMiB":0,"toolsMiB":0,"hardlinkedPercent":0,"sameFilesystem":false} | PACKAGE_STORE_OTHER_FILESYSTEM The disk GC last ran 15 min ago and reclaimed 0 MiB; worktrees hold 0.0 GiB, package stores 0.0 GiB, tool installs 0.0 GiB; 0% of the worktrees' and stores' bytes are hardlinked. |
        | is missing, before its first run           | is skipped        | fails  | DISK_GC_NOT_REPORTED |

    Scenario: A successful previous service result cannot hide overdue footprint inventory
      Given the command "cat /var/lib/personal-fleet-disk-gc/report.json" prints:
        """
        {"version":1,"finished":100800,"reclaimedMiB":21,"inventory":{"status":"pending","started":100800}}
        """
      When what the last disk GC run of the worker reported is read at 100900
      Then the check warns
      And the summary of the check is "The disk GC last ran 2 min ago and reclaimed 21 MiB; DISK_GC_INVENTORY_STALE: footprint inventory is overdue."
