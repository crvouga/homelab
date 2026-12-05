> This document was written for the fleet homelab was extracted from. Paths and
> commands were updated; some statements still describe that fleet and are being
> revised. The README is authoritative, and what a machine must offer to be a
> worker is listed only in [worker requirements](worker-requirements.md).

# Declarative remote workers

The public `homelab` CLI owns two primary operations:

```sh
homelab converge
homelab check --workers
```

The manager needs Node/npm, Git, SSH, Tailscale, and its own authorized T3 link.
What each worker must offer beforehand is listed once, in
[worker requirements](worker-requirements.md). Standard Ubuntu cloud-image users
already commonly have noninteractive sudo; otherwise establish the repository's
`authorize-sudo.sh` policy once during administrator enrollment. An image that
lets only root in (many rented servers) needs no hands either: when the
account `workers[].network.user` names cannot log in yet, or the SSH alias
logs in as root, `sync` creates that account once over the root login
(`ansible/ubuntu/worker-account.yml`: the key root was reached with and the
fleet's sudo rule) and continues as it. The developer toolchain never runs as
root, and the SSH policy turns root login off afterwards. Routine commands
never ask for or store an SSH/sudo password. Unknown host keys, a different device
identity, or missing privilege stop with a named action rather than bypassing trust.

Convergence binds one reviewed revision and worker membership. It transfers only
committed Git objects over SSH, bootstraps missing prerequisites, installs the
locked minimal tool profile and frozen dependencies, and applies Fleet's
Ansible policy. Developer checkouts and dirty work stay intact. A published CLI
uses its source provenance; a source project action explicitly selects checkout
HEAD. Private rosters contain connection paths and identities, not weaker policy.

| Requirement                        | Declaration and enforcement                                                                                                                                                                                                                                                   |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One consistent dependency set      | `mise.toml` worker profile, `mise.lock`, Ubuntu snapshot/package pins; exact versions and deployed input hashes checked live                                                                                                                                                  |
| Common service access              | Canonical required capabilities; declared GitHub account, worker's own renewable Vault session, authenticated singleton gateway catalog                                                                                                                                       |
| One gateway host                   | The CLI proxy runs only on the manager; ownership/audit/recovery code rejects any install on a worker and missing singleton state                                                                                                                                             |
| T3 connected and persistent        | One pinned T3 process: the desktop app in the auto-login session, or on a headless worker the pinned server as a lingering user unit; enabled/active with restart policy, bounded recovery timer, private endpoint, manager link matched to SSH-observed environment identity |
| No idle sleep and session survival | systemd sleep masks, logind policy, designated-user lingering; running policy and boot timing checked, not inferred from files alone                                                                                                                                          |
| Recovery after power loss          | Required boot services and recovery timers; on a physical worker the recognized restore-after-AC-loss firmware setting is set when the firmware exposes it, and read back afterwards (not applicable on a virtual machine); macOS `autorestart` where supported               |
| Always-on services                 | `Restart=always` drop-ins for ssh, tailscaled, docker (with `containers`) and beszel-agent (launchd `KeepAlive` on macOS); health requires the running unit to report that policy                                                                                             |
| Central dashboard                  | Pinned Beszel hub on the manager, every worker enrolled with its own token; health verifies hub reachability, registration, connection and fresh samples                                                                                                                      |
| No routine password prompts        | Verified BatchMode SSH, `sudo -n`, source-owned NOPASSWD policy; missing initial authorization is a failure                                                                                                                                                                   |
| Keep service authorization alive   | Native service credentials stay per-node; Vault self-renewal timer and GitHub recovery from authorized Vault credentials; expiring T3 links are reported before expiry                                                                                                        |

## Worker features

What a worker is built with beyond the base is declared in `fleet.json`:
fleet-wide under `worker.features`, or for one worker under its own
`features`. Each block may name a `preset` first; its own fields override
it. A fleet that names no feature gets what every worker had before features
existed.

| Feature      | Values                | Default   | What it decides                                                                                                                                    |
| ------------ | --------------------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `containers` | `true`, `false`       | `true`    | Docker: the Ubuntu packages, `docker.service`, the developer's `docker` group membership, the `docker-cli` tool and the Docker step of the disk GC |
| `session`    | `desktop`, `headless` | `desktop` | How T3 runs: the desktop app in an auto-login graphical session, or the pinned server as a lingering user service with no display manager          |
| `preset`     | `editing`             | none      | `editing`: no containers, a headless session and only the base tools (it adds no tool profile)                                                     |

What each feature installs is listed once, under `features` in
`ansible/ubuntu/policy.json`. A worker without it installs none of it, and its
checks (`worker:package:*`, `worker:service:docker`, `worker:docker-run`,
`tool:docker-cli`) report **not applicable** with the reason. Turning
`containers` off on an existing worker removes what homelab installed for it:
the packages (not purged: images and volumes under `/var/lib/docker` stay
until a person deletes them), the restart drop-in and the developer's group
membership. `converge --dry-run` lists what each worker will lose (`plan`,
under `removals`), and `worker:features` reports what the run removed and
fails with `WORKER_FEATURE_REMOVAL_INCOMPLETE` while any of it remains. A
headless worker installs no desktop-only package but removes none: a desktop
the machine came with may depend on them.

### Which workers run headless

Decision (issue 495): a worker that nobody sits at runs `session: "headless"`;
a worker whose screen a person uses, or that shares its screen
(`screenSharing`), runs `desktop`. That makes the always-on build and agent
machines (a mini PC in a rack, a rented server image, the `editing` preset)
headless, and keeps the desktop path for a machine someone logs in to. Both
paths stay supported: one setting per worker, and switching is a converge.

Why. On a desktop worker the T3 server is one process of the Electron desktop
app, next to the UI, the X11 or Wayland display stack, the GPU process, the
renderers and the accessibility bus. A diagnosed hang parked the main process in
a blocking socket send (`wchan` `sock_alloc_send_pskb`) while the local API
timed out, and every stop waited the full stop timeout (#501). The headless
server (`t3code-headless.service`) is the same server without any of those
peers: it starts at boot with nobody logged in, needs no display manager, GPU
or desktop packages, and waits for no graphical session. A desktop worker that
stays on the desktop app stores Chromium passwords in a file and disables
Chromium's Secret portal key provider (`--password-store=basic
--disable-features=DbusSecretPortal`), so the locked login keyring of an
unattended session cannot block its main thread or stall GNOME Keyring's Secret
Service for other desktop services. Whether headless also stops the
stalls is measured on the canary, not assumed (below).

What on a worker needs the desktop app, and what does not. Each row says where
it is established:

| Need                                                  | Desktop app? | Established by                                                                                                                                                                                                                                                                |
| ----------------------------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent turns, worktrees, builds                        | no           | T3 starts each agent with `systemd-run --user --scope` into `app-t3code-agents.slice`, a scope of the user manager and never of T3's unit. The VM test starts one with the environment of the headless server's own process and finds it there, under the managed limits      |
| Provider sign-in                                      | no           | T3 Code signs in each provider on the worker itself; homelab holds no provider login.                                                                                                                                                                                         |
| Pairing with the manager                              | no           | The manager has the worker mint a code with the pinned `t3 auth pairing create --json` over SSH and links it through its own T3 (`src/t3/peer-link.ts`, `src/t3/mesh.ts`); `~/.t3` and with it the environment identity are kept. The VM test mints a code against the server |
| The IDE interface (`src/ide/t3.ts`, #98)              | no           | What the manager measures of a worker's T3 is the private route, the environment identity at `/.well-known/t3/environment`, the link and the version: all served by the server on `127.0.0.1:3773`, the same address as the desktop app                                       |
| Browser tests (Playwright, Storybook)                 | no           | The `web` tool profile installs a pinned headless Chromium (`tasks/browser.yml`), checked by `worker:browser`. The VM test launches it with the server's environment and no display                                                                                           |
| T3's own preview browser                              | not settled  | Nothing in this repository starts, configures or checks it on a worker; it is a feature of the pinned T3 release, so a canary check below confirms the headless server offers it                                                                                              |
| Resource limits and the pressure guard                | no           | They act on `app-t3code-agents.slice`, `t3code-*.scope` and `run-*` units under the user manager (`tasks/resources.yml`, `pressure-guard.py`), whichever unit started T3                                                                                                      |
| Recovery (`personal-worker-recovery`, `t3-health.sh`) | no           | It picks `t3code-headless.service` when that unit is enabled and then waits for no graphical session                                                                                                                                                                          |
| Screen sharing (`screenSharing` in `fleet.json`)      | yes          | GNOME remote desktop shares the auto-login session; a worker with `screenSharing` is a desktop worker, and nothing refuses declaring both                                                                                                                                     |
| A person using the machine                            | yes          | The UI is the desktop app (on the manager, T3 desktop connects to the worker's server either way)                                                                                                                                                                             |

What behaves the same under `t3code-headless.service`, and what was changed or
differs:

- **Agent scope creation.** A scope is created in the user manager, so the
  unit that started T3 only matters for the environment T3 hands down
  (`XDG_RUNTIME_DIR`, which `systemd-run --user` needs, `TMPDIR`,
  `NODE_OPTIONS`): the two units declare the same ones. The limits of
  `t3code-*.scope` and `run-*` are drop-ins under `/etc/systemd/user`, which
  match by name. Agent sessions are verified in the environment of the unit
  the worker runs (`agent:service-environment`); it used to read the desktop
  unit's, which on a headless worker does not exist, so the sessions were
  tried without `T3CODE_HOME`, `TMPDIR` and `NODE_OPTIONS`. Fixed.
- **The pressure guard's cgroup paths.** It is given
  `…/user@<uid>.service/app.slice/app-t3code.slice/app-t3code-agents.slice`
  (agents) and `…/app.slice` (detached jobs), independent of T3's unit; the
  agent session limit counts `app-t3code-agents-*.slice`. Both have scenarios
  that name `t3code-headless.service` as a unit the guard never stops or
  refuses. Stopping or restarting T3 leaves agent scopes running; the VM test
  restarts the server with an agent scope running.
- **`Delegate=memory`.** The desktop unit delegates the memory controller and
  keeps its own processes in a `DelegateSubgroup=app` only so that Electron
  renderers can be moved into a subgroup with a memory ceiling
  (`t3-renderers.py`, `worker:t3-renderers`). A server has no renderers, so
  the headless unit delegates nothing and `worker:t3-renderers` is asked of
  desktop workers only. Everything else the desktop unit declares (restart,
  stop timeouts, `CPUWeight`, `IOWeight`, `MemoryLow`, `OOMScoreAdjust`,
  `ManagedOOMPreference`) the headless unit declares identically, and the
  listener sits in the unit's own cgroup, where `worker:t3-protection`
  measures its reserve.
- **`t3-health.sh`.** The same script recovers either unit: a stopped server is
  started, a server whose local API misses three checks is restarted after a
  hang snapshot and with backoff, a release or policy restart waits for an idle
  worker and is bounded by `t3RestartMaxDeferralHours`. The idle probe reads
  `~/.t3/userdata/statev2.sqlite`, which the VM test confirms the server
  creates.
- **Loading a changed policy.** `t3-policy.yml` restarted only the desktop
  unit, so a headless worker staged a changed policy (a new provider instance,
  a policy edit) and never loaded it until T3 happened to restart, and
  `t3:policy-loaded` failed. It now restarts the unit of the worker's session
  (`t3_unit`), with the same idle-only rule. Fixed.
- **Differs, on purpose.** No desktop packages, no auto-login, no
  `t3-local-only.py` (the server is started with `--host 127.0.0.1` itself),
  no screen sharing, no renderer limit, and the manager's desktop
  preferences (`t3:client-settings`) are installed without restarting anything.

Switching a worker. In the consumer's `fleet.json` set `features.session` to
`"headless"` on that worker (or the `editing` preset, which also turns
containers off), commit, and run `homelab converge`. The play stops and
removes the desktop unit, installs `t3code-headless.service` from the pinned
server archive the toolchain already holds, keeps `~/.t3` (environment
identity, pairing, history), repoints recovery to the new unit and starts it;
`converge --dry-run` lists what the worker loses. Back to `desktop` is the same
edit and also keeps `~/.t3`. Apply this change in the consumer project.

Canary, before more workers follow: converge one unattended worker, confirm
`worker:t3-recovery`, `worker:t3-health`, `worker:t3-protection` and the
resource checks pass and the manager's link reconnects; open T3's preview
browser on a thread of that worker; and compare the restarts and slow probes
of `worker:t3-stability` over a week of normal agent load against the other
worker, which stays desktop. If the watchdog still restarts the headless
server, the cause is not the desktop stack, and #496 and #497 are what remain.

## The class of a machine

The probe records each worker's class before anything is installed
(`platform:machine-class`): **physical**, **virtual** (systemd-detect-virt
names a hypervisor) or unsupported (a container or WSL2, refused by
`platform:environment`). A virtual machine has no lid, no battery and no
firmware its guest can read, and its provider restarts it after a power loss,
so `worker:power-loss-recovery` and `ubuntu:lid-policy` report **not
applicable**, with the reason and the worker's optional `powerRecoveryNote`
(for example "provider restarts instances"). The sleep masks are still
checked: a guest can be suspended by its own idle policy. On a physical
machine nothing changes. A not-applicable check is counted apart, shown with
its reason in text and in `--json`, and never fails a run, not even with
`--strict`.

## Size

The minimum size of a worker for the editing workload is stated in
[worker requirements](worker-requirements.md), from `sizing.minimumWorker` in
`ansible/ubuntu/policy.json`. The probe measures it before anything is
installed and refuses a smaller machine with `WORKER_SIZE_BELOW_MINIMUM`
(`platform:worker-size`); the baseline asserts the same before it installs a
package.

The disk homelab itself installs is measured every night: the
fresh-box job converges a stock Ubuntu image of each accepted release on
amd64 and arm64, measures what each part takes, and fails when a part
outgrows its budget in `sizing.footprintMiB`
(`features/fresh-box/fresh-box.feature`). Measured on Ubuntu 26.04:

| Part                                         | amd64        | arm64        | Budget   |
| -------------------------------------------- | ------------ | ------------ | -------- |
| Base tools with the agent CLIs, and `go`     | 5184 MiB     | 4830 MiB     | 6144 MiB |
| The fleet's checkouts (up to four revisions) | 189 MiB each | 189 MiB each | 1024 MiB |
| Tool profile `web` (its tools)               |              | 135 MiB      | 256 MiB  |
| Tool profile `rust`                          |              | 1562 MiB     | 2048 MiB |
| Tool profile `jvm`                           | 437 MiB      | 303 MiB      | 640 MiB  |

What is not measured there, and stays an estimate: Ubuntu Server itself
(about 3 to 5 GiB), the system packages of the baseline, the headless
Chromium the `web` profile installs as packages, the swap file (half of
memory), and the engine and images of `containers`. The minimum adds those
to the measured parts with room for the disk floors below.

The disk and memory lines of the worker policy scale with the machine: each
is a share of the root filesystem or of memory between a lower and an upper
bound (`sizing.thresholds`), with higher disk warning and cleanup caps for large build disks.
The warning starts below 15% free (capped at 256 GiB); cleanup pressure starts
below 20% free (capped at 512 GiB). Small workers intentionally reserve more
space too: a 40 GiB disk now warns below 6 GiB and cleans below 8 GiB.
Configured notify targets receive disk warnings before they become failures.

| Line                               | Share         | Lower    | Upper      |
| ---------------------------------- | ------------- | -------- | ---------- |
| Swap file (created only when none) | 50% of memory | 1024 MiB | 8192 MiB   |
| Free disk the baseline keeps       | 5% of disk    | 2048 MiB | 4096 MiB   |
| Disk guard floor                   | 3% of disk    | 1024 MiB | 3072 MiB   |
| Disk GC pressure line              | 20% of disk   | 4096 MiB | 524288 MiB |
| `worker:capacity:disk` warns under | 15% of disk   | 3072 MiB | 262144 MiB |
| `worker:capacity:disk` fails under | 2% of disk    | 1024 MiB | 2048 MiB   |

`worker:agent-sessions` reports how many agent sessions run and how many the
memory policy supports while each runs a build. The estimate deducts the
system and T3 reserves, then budgets 512 MiB per session and 4096 MiB per
build. Both T3 worker units set the Node old-space limit to the build budget.
That budget is an estimate, and a generous one: it reserves a build for every
session at once. So it decides the `AGENTS_OVER_CAPACITY` warning only where
nothing was measured. The kernel’s aggregate peak measures what sessions used at the same moment,
including sessions that have since ended. When available, this decides
whether memory usage exceeded the budget. Without it, a sum of individual
peaks above budget gives the separate `AGENT_PEAK_PROJECTION` advisory.
The number of sessions is a recommendation, not an admission limit: T3 Code starts a
session whenever it is asked for one and its administrator policy has no limit
on them, so nothing refuses the next session and the check says so. What is
always enforced is memory: each agent and the agents together are capped, and
sustained memory pressure requests a scan for processes left in settled worktrees.
Under sustained CPU pressure the guard stops the agent that kept a core busy.

What runs is counted from the scopes T3 Code starts its agents in, which is
not always one for each session:

| Scope                                           | Counted as                                                                 |
| ----------------------------------------------- | -------------------------------------------------------------------------- |
| `t3code-claude-*` and every other agent         | One agent session                                                          |
| `t3code-codex-*`, `t3code-opencode-*`           | One process that serves every session of that agent, however many they are |
| `t3code-terminal-*`, `t3code-preview-browser-*` | Not counted: a terminal a person opened and a preview browser are no agent |

Nothing on a worker says how many sessions a shared Codex or OpenCode process
serves, so the check names those processes as what they are ("6 agent
processes running: 4 agent sessions, and 2 that Codex or OpenCode serves all
its sessions from") and compares the number of processes with the
recommendation. A worker that runs many Codex or OpenCode sessions therefore
runs more sessions than the check counts.

The estimate cannot be right for every worker, so the check holds it against
the agents running now: the median and the largest of their memory peaks (the
kernel's `memory.peak` of each agent scope), how far the estimate is from that
median and how many sessions the worker would support at it.

### A limit on agent sessions

`agentSessionLimit` is the opt-in for a worker that refuses sessions above a
number you choose: fleet-wide under `worker`, or on one worker, which replaces
the fleet-wide one. It is a whole number from 1; without it nothing is
installed and nothing is refused.

```json
"worker": { "agentSessionLimit": 12 }
```

What it counts is the scopes T3 Code starts agents in, in the slice it owns:
one for each Claude session, one shared by all the threads of Codex or of
OpenCode, and one for a preview browser, which the kernel cannot tell from an
agent. Terminals, the service OpenCode's sessions share, and the scope T3
probes with when it starts, are in another slice and are never refused. So
the number that counts toward a limit can differ from the number of agents
the check reports running. A T3 that restarts resumes the sessions
it ran, and those count like any other.

Neither T3 Code nor systemd can count those scopes, so the kernel does. The
user unit `personal-fleet-agent-session-limit.service` of the worker's own
user manager writes `cgroup.max.descendants` on that slice, two scopes above
the declared limit, and looks again every two seconds because the slice
exists only while an agent runs. The kernel then refuses the next agent two
scopes above the declared limit: the thread fails, "exited with code 1 before
it started", and `Failed to create cgroup` is in the user's journal.
`worker:agent-sessions` says when a worker is at its limit, and fails with
`AGENT_SESSION_LIMIT_INACTIVE` when a declared limit is not held.

Ending a session admits the next one. To lift the limit at once on a worker,
stop the unit (`systemctl --user stop personal-fleet-agent-session-limit.service`):
it puts the kernel's limit back to `max` as it ends. To remove it, delete
`agentSessionLimit` and run `sync`.
`features/monitoring/agent-session-limit.feature` proves each of these
against the pinned T3 server on a disposable machine.

Projects can serialize heavy builds across their worktrees by running them
under the same user-owned lock, for example
`flock "$XDG_RUNTIME_DIR/project-build.lock" npm run build`.

## Package pins and security updates

A pin in `ansible/ubuntu/policy.json` is a **minimum**, never a hold. Ubuntu
keeps installing updates by itself, and a worker is not turned red by
one:

- The Ubuntu baseline installs a pinned package from the snapshot only when it
  is absent or older than its pin, and never downgrades
  (`ansible/ubuntu/tasks/install.yml`; every pinned package, `systemd-oomd`
  included, goes through it).
- What Ubuntu installs unattended is declared in
  `/etc/apt/apt.conf.d/52personal-fleet-unattended-upgrades`: every update of
  Ubuntu's own archives (security, regular updates and ESM), no removals, and
  none of Docker's or Tailscale's, which stay at their pins. A worker needs no
  person to keep it current: it reboots itself for kernel and library updates
  while it runs no agent turn (`personal-fleet-idle-reboot.timer`), and
  `worker:updates-pending` fails when updates are pending and
  `unattended-upgrades` has not run.
- `worker:package:NAME` passes at the pin, **warns** with
  `PACKAGE_NEWER_THAN_PIN` above it, and fails with `PACKAGE_BELOW_PIN` below
  it or when the package is missing. A warning does not block convergence or
  readiness; it says the pin can be raised when the snapshot moves.
- Tailscale follows the same rule: a newer Tailscale is kept; an older one
  stops with `TAILSCALE_UPGRADE_PENDING`, because upgrading an active VPN can
  drop SSH. `converge --maintenance-reboot` upgrades it to the pin in a
  detached unit and waits for the worker to answer again.

After an unclean power loss a worker reaches "T3 answers on loopback" with
no one at the machine. `t3Service.bootServingSeconds` (`ansible/ubuntu/policy.json`,
180 seconds from the boot) is that limit, and `worker:t3-health` fails with
`T3_BOOT_SERVING_LATE` when the first successful loopback probe exceeds that limit.
The boot-time probe keeps its first observation in the worker's runtime
directory across T3 restarts. Measurement begins on the first boot after
installation. The watchdog and the external route both need the loopback
API. A desktop
worker's unit stores Chromium passwords in a file under `T3CODE_HOME` and
disables Chromium's Secret portal key provider (`--password-store=basic
--disable-features=DbusSecretPortal`), so a locked login keyring never blocks
the T3 path or GNOME Remote Desktop while the desktop's XDG Secret portal stays
active; the RDP credential stays in the volatile session keyring. The VM test
power-cycles the guest without a clean shutdown and requires the loopback
API to answer and the production probe to record readiness within that
limit. The optional desktop VM run also checks this limit and verifies RDP
control while the login keyring is locked. Fleet acceptance also requires
checking tunnel registration after a power cut on the deployed worker.

The recovery timer keeps its unit name and watchdog log across upgrades.
It operates the managed T3 service. A missing desktop session still reports
`T3_NO_GRAPHICAL_SESSION`. If graphical auto-login fails, restore the
graphical session before the desktop worker can serve T3 again. The
headless worker can recover without a display or login.

A manually started desktop keeps its listener and turns until an explicit
`converge` adopts it while idle. If convergence found it busy, rerun
`converge` when its turns finish. Workers still running or enabling the former
upstream `t3code.service` must finish their turns and stop and disable that
unit before converging. Convergence removes the fleet's old coding-agent
launcher link and leaves agent credentials in place.

A package run cut off by a power loss is finished by the next sync: the
baseline waits for the APT lock, runs `dpkg --configure -a` once (bounded to
ten minutes) and audits again; only a database still inconsistent stops with
`APT_STATE_BROKEN`. When the cut-off run left one of the bootstrap's own
packages unconfigured (an upgrade of `python3` or `git`, say), the bootstrap
makes the same repair before it installs what it lacks, whoever started the
run, waiting up to two minutes for a package process that holds the lock;
only a database still inconsistent stops it with `DPKG_INTERRUPTED`.

Health does not mutate configuration, renew tokens, log in, install software, or
make billable inference requests. It audits the immutable desired worker deployment,
not an unrelated developer branch. Every declared worker must be enrolled and
reachable, unless it is parked (`homelab park`): a parked worker
is listed as parked and never contacted. Extra service hosts are listed as outside scope. Required failures,
warnings and unverified checks prevent a ready result; explicitly non-required
checks remain visible without inventing a pass.

The desired fleet contract is stronger than today's live acceptance. A real
power-loss test cannot be proved by the firmware reporting the setting:
`sync` sets a recognized restore-after-AC-loss setting when the
firmware exposes one, and `worker:power-loss-recovery` reads it back.
Firmware that exposes no such setting stays unverified. A virtual machine's
provider restarts it. A
still-running headless `t3code.service` needs a deliberate migration to the
desktop app; convergence preserves active work instead of killing it. External providers can
revoke authorization; renewal is not a substitute for an initially granted,
renewable node identity. Required expired/missing credentials remain failures,
never interactive password prompts or successful receipts.

Cloud resources, Vault roles/policies and secret values remain exclusively owned
by the OpenTofu roots. Worker configuration belongs to Fleet's Ansible policy and
mise. Runtime logins/renewal do not provision cloud resources. Existing SSH keys,
T3 pairing data, provider identities and the gateway's encrypted recovery state
are never cloned from another node.

The normal manager apply flow reports configuration application separately
from readiness and advances the applied-revision receipt only after required
acceptance succeeds. Read the remaining release gates in [ubuntu-sync.md](ubuntu-sync.md)
before treating any release as complete fleet certification.

## Manager resource coverage

The macOS manager has scheduled disk collection, bounded scheduled-job logs,
and background CPU and I/O priority for its collection and notification jobs.
These persist as user LaunchAgents at login. Converge installs and reloads
the jobs; `manager:job-logs`, `manager:disk-gc` and `manager:legacy-agents`
measure their configuration and loaded state.

macOS does not provide the Ubuntu workers' cgroup CPU/memory/I/O admission,
pressure guard or low-disk writer guard. `manager:resource-coverage` always
warns with `MANAGER_RESOURCE_GUARD_UNSUPPORTED` and enumerates those gaps.
The collector's target is a cleanup goal, not a disk reserve. Check
`manager:disk` and `manager:disk-gc` for early capacity warnings, retain room
for the manager's services, and run agent workloads on protected Ubuntu
workers. A missed target or a failed collection operation remains a warning.

On Ubuntu workers the low-disk guard covers user leaf cgroups and the managed
collector's cgroup, including slow writers and newly appearing groups. It
does not stop unrelated system services. The collector refuses remote fetches
below its declared pressure reserve and caps each fetch process’s output file
size using the policy’s `diskGcFetchMaxMiB`; a failed/refused fetch keeps worktrees.
Stale unopened Git temporary packs are collected independently of fetching.
An incomplete open-file inventory keeps all temporary packs.

## T3 workload pressure

On workers, ordinary T3 agent scopes, terminals and automatically named
detached jobs share the managed agents slice. The slice limits memory, swap,
and disk reads. systemd resolves the filesystems containing the root,
temporary files and the development home to their backing block devices.
Confirm the device and both read limits in the kernel's `io.max` after
converge, especially on workers with layered storage.

The application slice adds a shared memory and swap ceiling for the agents
slice, desktop ACP children and the T3 backend. SSH login scopes and system
services such as Tailscale sit outside it. The pinned T3 backend creates ACP
groups inside its own cgroup. ACP therefore shares the application ceiling
with the backend and its relay client. Independent ACP disk limits and
per-session OOM isolation require T3 to launch ACP under a separate workload
parent.

The worker samples host pressure, blocked tasks, disk latency, and kernel
cgroup limits independently of SSH. It keeps four hours of recent samples
at the nominal interval under `/var/lib/personal-fleet-workload-evidence`.
Use the timestamps in the JSON files to correlate with the T3 user journal
and the local relay client log. Samples record warning counts and relay
timeout signals without retaining log messages.

For canary acceptance, run concurrent builds, type checks and disk-heavy work
from an ordinary agent, a T3 terminal and an ACP session. Check their live
cgroup ancestry and `io.max`, and repeatedly run a fresh authenticated SSH
command, a private HTTPS request and a T3 Connect operation during the load.
Record response times and correlate any failures with the worker samples.
