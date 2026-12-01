> This document was written for the fleet homelab was extracted from. Paths and
> commands were updated; some statements still describe that fleet and are being
> revised. The README is authoritative, and what a machine must offer to be a
> worker is listed only in [worker requirements](worker-requirements.md).

# Developer fleet: one manager (macOS) and stateless workers (Ubuntu)

## Release status

What is proven, and where:

| Evidence                                                                 | Where                                                                                                                                     |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| A bare Ubuntu machine bootstrapped over real SSH, then repeated          | `features/fresh-box/fresh-box.feature`, on every pull request (each accepted release, amd64 and arm64)                                    |
| One run over several machines, one versioned report, no partial receipt  | `features/fresh-box/fleet.feature`                                                                                                        |
| Interrupted checkout, package installation and toolchain setup resumed   | `features/fresh-box/fleet.feature`                                                                                                        |
| Overlapping runs, a dropped connection, a held APT lock, no DNS, no disk | `features/fresh-box/fleet.feature`                                                                                                        |
| A failed canary stops promotion; a changed host key is never touched     | `features/fresh-box/fleet.feature`, `features/orchestration/fleet-sync.feature`                                                           |
| Offline, unapproved and replaced devices                                 | `features/orchestration/fleet-sync.feature` (the tailnet is injected)                                                                     |
| T3 route, origin policy, pairing redaction, service environment          | `features/core/t3-access.feature`, `features/agents/native-agents.feature`                                                                |
| Vault renewal and policy outcomes, provider incompatibilities            | `features/core/worker-checks.feature`, `features/agents/provider-failures.feature`                                                        |
| Beszel agent privileges, evidence, backups and the stock API             | `features/monitoring/`, and `ansible/monitoring/tests/upstream.py` against the pinned binaries (backup restored into a separate instance) |

A container has no systemd, so the fresh-box runs prove bootstrap,
interruption and fault handling, not a booted desktop session. What only a
live fleet can show is checked by `sync` itself on every run and stays a
failed or skipped required check until it is true; nothing advances a success
receipt before then:

- the private T3 route reached from a separate tailnet client, and a paired
  conversation with a tool action (`t3:manager-endpoint`, `t3:paired-access`,
  `t3:end-to-end`);
- each provider route signed in on its real account, under the T3 service's
  environment (`provider:*`, `agent:service-environment`);
- unattended Vault renewal under the fleet's real policy
  (`worker:vault-renewal`, `worker:proxy-authentication`);
- private Beszel metrics from every worker and a scheduled off-host hub backup
  (`beszel:*`, `beszel:backup`);
- reboot, logout and crash recovery of a real GNOME session
  (`worker:t3-recovery`, `ubuntu:boot-policy`).

Reproduce the disposable runs with
`HOMELAB_TEST_FRESH_BOX=1 bun test features/fresh-box`; the VM procedure for
a full systemd guest is in [`ansible/ubuntu/tests/README.md`](../ansible/ubuntu/tests/README.md).

## One command, from the manager

```sh
homelab converge
```

`homelab converge` executes the manager-push implementation:

```text
resolve enrolled fleet
→ inspect Tailscale and verified SSH
→ bootstrap missing remote prerequisites
→ apply one approved exact revision
→ establish fresh SSH connections and check readiness
→ report every target, including offline and blocked nodes
```

Bare invocation selects every canonical Linux and macOS node. It does not mean
“this computer,” and the manager is not implicitly a deployment target. Its own
node is targeted only if explicitly declared in Fleet membership. Workers are the
Ubuntu releases the [support matrix](support-matrix.md) lists; it also says what
is refused (macOS and Windows workers, WSL2, containers) and why.
`--node ID` filters troubleshooting/rollout. `--all` is an explicit spelling of the
default. Neither flag authorizes managing arbitrary Tailscale peers.

Roster-level workspace convergence lives in `homelab repair --repair workspace`, which previews until `--apply --yes`.
The new manager report is version **2**, deliberately replacing the unshipped
local-first converge version 1 contract.

## Prerequisites and first enrollment

The manager needs Node/npm (Node `^22.13.0 || >=23.5.0`), an OpenSSH client,
a working Tailscale daemon, and Git for approved source preparation. npx cannot
execute without Node/npm. Existing shared setup remains
[`bootstrap/bootstrap.sh`](../bootstrap/bootstrap.sh); run that tracked
bootstrap on a manager without developer tools, then invoke the same command.
Do not install an unrelated fleet installer. The npm command’s help, catalog and
structured missing-enrollment result require neither Bun nor a checkout.

On first interactive use the command resolves only canonical machines through
existing SSH aliases, tests strict SSH access, and offers one enrollment
confirmation for the verified connections. The apply approval binds a fingerprint
of the selected revision, policy and connection records; changed bindings fail
with `FLEET_PLAN_STALE` before source preparation or remote mutation. It stores private overrides mode 0600. Unknown host keys are never accepted automatically. Compare fingerprints
out of band before enrolling trust. Unreachable machines remain listed; what a machine
needs to be reachable the first time (SSH with a key, a known host key, the
tailnet, or first-boot data that provides them) is listed in
[worker requirements](worker-requirements.md). No software on the manager can
bootstrap a disconnected box.

A previously configured manager uses saved connection bindings and its approved
revision. A changed Tailscale device ID is a replacement gate, even if the old
DNS name and SSH alias still resolve. Enrollment never copies host keys,
Tailscale state, provider OAuth, or another machine’s T3 environment.

Remote developer-tool prerequisites are not required: the initial SSH probe uses
POSIX facilities. Approved application sends a Git bundle of that one commit
(its files, no history; the worker checkout is shallow) and the bootstrap
script extracted from that exact commit over verified SSH. A worker that
already has the revision receives nothing, and the toolchain setup is skipped
while its inputs (`mise.toml`, the locks, `scripts/dev`) are unchanged since a
successful setup within the last day. It installs missing
Ubuntu bootstrap packages through signed APT, then uses the existing mise and
frozen dependency installer. Bootstrap APT packages use the installed Ubuntu
archive configuration, because a new machine cannot reach the HTTPS snapshot
before it has CA certificates; the baseline then pins each of them, Ansible
included, to the exact version in `ansible/ubuntu/policy.json`. The interactive manager flow can request native sudo authorization over a verified SSH terminal after the consolidated apply confirmation. It validates and installs the designated-user sudo policy; passwords are never captured or stored. Missing administrator permission, an unmanaged conflicting sudoers fragment, or unavailable terminal remains action-required. JSON and unattended runs never prompt and require existing noninteractive sudo.

## Policy, ownership and private state

- `fleet.json` and `definition.schema.json`: portable machine
  IDs, aliases, OS, singleton roles and Ubuntu release policy.
- Private manager overrides: `--config PATH`, `PERSONAL_FLEET_CONFIG`, or the
  roster in the [fleet state](state.md), using the existing roster schema.
  Preserve workspace/runtime paths, capabilities and explicit `tailscaleId`
  bindings.
- Workstation network consumers derive their inventory from the fleet
  configuration; conflicts fail rather than silently winning.
- Manager approval: the `enrollment` document in the [fleet state](state.md).
  Manager deployment lock: `~/.local/share/personal/fleet/manager/sync.lock`.
- Remote source: `~/.local/share/personal/fleet/revisions/FULL_SHA`.
  Remote lock file: `~/.local/share/personal/fleet/remote-operation.lock`, held
  with `flock` on Linux and the same descriptor through Python `fcntl` on macOS.
  An operation waits five seconds for it before it is refused, so a manager's
  look at the lock (which takes it for an instant) never refuses one.
  Never repurpose a development checkout or reset dirty worktrees.
- Fleet owns `ubuntu/`, `macos/` and `monitoring/`; mise manifests, locks and
  `scripts/dev` own developer tools. CLIProxy deployment/auth/recovery stays with
  `cliproxy`. Cloud resources, DNS, Vault policy and tailnet access
  policy stay with OpenTofu and are not modified by this command.

The repository is public. Existing portable host metadata was retained during
migration; do not publish device IDs, private keys, manager-specific secrets,
credentials, backups or runtime databases. Intentional persistent policy changes
must be reviewed in Git. Emergency service restarts do not authorize permanent
untracked configuration edits.

## Preview, approval and results

```sh
homelab converge --dry-run --json
homelab converge --revision FULL_40_CHARACTER_SHA --dry-run --json
homelab converge --revision FULL_40_CHARACTER_SHA --non-interactive --json
```

Preview can query Tailscale and establish read-only SSH sessions. It never enrolls,
authenticates to a provider, installs, creates pairing material, schedules work or
writes configuration. JSON/noninteractive modes never prompt or open a browser.
`sync` applies on invocation with no confirmation prompt; use `--dry-run`
to preview. `--apply --yes` is still accepted for existing scripts. Initial
trust/enrollment of new connections still asks separately.

Select one full lowercase commit SHA. Approval is saved on the manager and
retained throughout the run. New package versions do not silently replace saved
approval. Promote a reviewed release with the explicit `--revision SHA` invocation.
Use `homelab@VERSION converge ...` for automation; unversioned npx
is convenience, not a reproducibility guarantee. Dirty review artifacts have no
automatically approved source SHA.

Version 2 JSON contains `execution: manager-push`, desired revision, per-node
reachability, applied revision (null when not verified), checks, durations,
candidate count and the private dashboard URL when the enrolled hub resolves.
An absent applied revision is not “unchanged.” Every required skip/failure keeps
readiness incomplete. Exit 0 means the requested read-only inspection or required
checks passed; 1 means incomplete/action-required/failed; 2 means invalid usage or
refused configuration. JSON is one document on stdout, with no child process logs.

These are distinct facts: configuration applied; local services healthy; fresh
manager connection verified; authenticated IDE/T3 tool execution verified.
Neither an HTTP 200 nor a successful installer establishes the last fact.

## Machine policy by platform

Every machine-level setting is declared in Ansible using only `ansible.builtin`
modules, applied by `node-converge` after source bootstrap, and then measured
independently. Bespoke TypeScript remains only where a native CLI or API has no
declarative owner: T3 service lifecycle, Beszel enrollment tokens, provider
verification and the CLIProxy singleton.

| Policy                      | Workers (Ubuntu 26.04 or 24.04, stateless)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Manager (macOS, singleton)                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Never sleep                 | systemd sleep targets masked; logind lid/idle policy; GNOME power plugin set to `nothing`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | never sleeps on AC power (`pmset -c sleep 0`, `macos/manager.yml`, verified as `manager:power`); battery sleep is left to the human                                                                                                                                                                                                                                                               |
| No automatic logout or lock | GNOME `lock-enabled false`, `idle-delay 0`; designated-user lingering                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | not managed (the human uses it)                                                                                                                                                                                                                                                                                                                                                                   |
| Always-on services          | drop-ins `Restart=always`, `StartLimitIntervalSec=0` for ssh, tailscaled, docker, beszel-agent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | singleton services under launchd and Docker Desktop (see the last row)                                                                                                                                                                                                                                                                                                                            |
| T3 health and connection    | `sync` and `status --workers` require `worker:t3-health` (local API answers), `t3:manager-endpoint` (manager HTTPS over Tailscale) and `t3:paired-access` (manager T3 link reachable)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | the human's T3 desktop holds the links to every worker (`t3:paired-access`)                                                                                                                                                                                                                                                                                                                       |
| Memory safety               | `systemd-oomd` (swap 90%; no aggregate agent PSI kills); `user.slice` `MemoryMax=90%`; T3 reserves memory and CPU/I/O weight in its service and the desktop application scope that hosts the listener; each `t3code-*.scope` agent `MemoryMax=30%`, `OOMPolicy=continue`, `IOAccounting=yes` (the pressure guard reads its `io.stat` and `cpu.stat`); zram at priority 100 (25% of memory up to 8 GiB), with disk swap retained for overflow; the agent pressure guard sheds one agent on sustained CPU, memory or I/O pressure                                                                                                                                                                                                                                                                                                                                                                      | not managed                                                                                                                                                                                                                                                                                                                                                                                       |
| Disk safety                 | `personal-fleet-disk-guard` kills only the top user-cgroup writer below 3 GiB free, never deletes files; hourly (every 15 minutes with `storage.disposable`) `personal-fleet-disk-gc.timer` deletes git-ignored build output (`node_modules`, `.cache`, `dist`, ...) in checkouts idle 7d (12h under 15 GiB free) with no process inside, plus unused Docker images and build cache, never source, worktrees or volumes; journal 1G; `/tmp` 25% of RAM, aged 2d hourly, a measured write probe (`TMP_QUOTA_EXHAUSTED`), and T3 agents use disk-backed `/var/tmp` (`TMPDIR`, aged 14d); Docker log rotation                                                                                                                                                                                                                                                                                           | not managed                                                                                                                                                                                                                                                                                                                                                                                       |
| Tailscale                   | pinned APT package, `tailscaled` enabled, native login required                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Tailscale app, human login                                                                                                                                                                                                                                                                                                                                                                        |
| Dashboard agent             | pinned native binary, hardened `beszel-agent` systemd unit as user `beszel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | not installed                                                                                                                                                                                                                                                                                                                                                                                     |
| Credential renewal          | user timer `personal-worker-auth` renews the node's own Vault token every 10min; `personal-worker-github` signs it in to GitHub from the stored token ([GitHub](github.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | the human's own Vault and GitHub sessions                                                                                                                                                                                                                                                                                                                                                         |
| Noninteractive sudo         | validated `/etc/sudoers.d/personal-fleet-USER`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | only `pmset -c`, granted once by `manager-privilege.yml` (`-K`)                                                                                                                                                                                                                                                                                                                                   |
| T3 worker app               | pinned desktop `.deb` is the only T3 process (UI plus embedded server) on a desktop worker, and the pinned server as the lingering user unit `t3code-headless.service` on a headless one (`features.session`; no session is waited for); GDM auto-login, user unit `t3code-desktop.service` bound to the graphical session with `Restart=always`; `personal-worker-recovery` runs a copy of `t3-health.sh` installed in `/usr/local/lib/personal-fleet` every minute: it stops and disables a still-running headless `t3code.service`, reports `T3_NO_GRAPHICAL_SESSION` and restarts the display manager (three times at most) when there is no session, starts a stopped app after `reset-failed`, restarts one whose local API missed three checks, and restarts one on another release than the installed one or with a deferred policy restart once it runs no agent turn; administrator policy | not a worker                                                                                                                                                                                                                                                                                                                                                                                      |
| T3 providers                | the same managed instances (`fleet/agents/t3.json`) through locked T3 administrator policy                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | reconciled into the human's T3 settings by `sync` (`t3:providers`) with the ownership-safe `t3-reconcile` engine, so every T3 offers the identical set; unrelated and unmanaged instances are preserved. `sync` also applies the same proxy agent profiles (`configuration:apply`) and verifies the shared Vault gateway credential end to end with `provider:*:inference`, exactly as on workers |
| Singleton services          | never; clients of the manager's services only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | every singleton runs here: CLI proxy (`cliproxy`), Beszel hub (`workstation/monitoring`)                                                                                                                                                                                                                                                                                                          |

Under sustained host memory pressure the guard selects the leaf agent scope
using the most RAM plus swap. Under CPU pressure (80% full PSI) it selects
the leaf that itself used at least that share of one core in every interval
of the grace period, read from `cpu.stat`. Under I/O pressure a scope must
itself be stalled and account for more than half of a device’s measured read
and write bytes throughout the grace period. Memory is relieved before CPU,
and CPU before I/O, when more than one holds. A quiet session can keep
running while the guard pauses new admissions. The guard journals the signal,
host PSI and scope size, plus the CPU time for a CPU decision and the device,
interval byte counts and scope PSI for an I/O decision.

The worker's designated `user@<uid>.service`, and agent and thread slices, use `ManagedOOMMemoryPressure=auto`: reclaim at
`MemoryHigh` is throttling, not evidence that a whole session must die.
This overrides Ubuntu's vendor pressure killer on that user service as well
as the former nested slice policy. Their existing hard memory, swap and task caps remain, as do the per-agent
caps, host pressure guard, user memory reserve and root swap-exhaustion
policy. Host-wide pressure or exhausted swap can still stop a workload.

Converge migrates the existing slice drop-ins and removes persistent and
runtime `systemctl set-property` overrides for the declared agent slice
properties, including pressure mode and its old threshold, on both aggregate
and existing thread slices. It also removes pressure-property overrides for
the designated worker user service from system.control. Reloading the user manager applies the policy
to the active user service and slices without restarting T3 or agents. Overrides on unrelated
units are preserved. Custom higher-priority drop-ins and ancestor policies
remain administrator-owned: inspect them if pressure kills persist.
`ubuntu:resource-safety` refuses an aggregate slice still using pressure
killing; `worker:pressure-events` reports recent systemd-oomd agent kills
separately from pressure-guard interventions.

The disposable VM checks this migration with active slices and both forms
of override, verifies the session PID survives, then checks a repeat apply
is unchanged. Concurrent compilation and tests share a session with paced
reclaim targeting 75% local full PSI; the observed pressure depends on the
guest and storage. A separate runaway allocation
must trigger the kernel's per-agent OOM cap while its supervising session,
a quiet session, T3 and SSH survive (`ansible/ubuntu/tests/vm.py`).

Credential sync is deliberately indirect: no secret is copied between machines.
Each worker has a Vault token of its own, kept in a document of its own,
`<mount>/<project>/workers/<id>` (fields `token` and `accessor`; `<project>`
is the first segment of the `proxy-client-key` path). The manager issues it
with `homelab replace --id ID --apply --yes`: a periodic orphan
token under the policy `fleet-worker-<id>`, which reads the fleet's shared
document and the worker's own document and nothing else, so one worker's
token cannot read another's (`features/fleet-sync/worker-credentials.feature`
proves it against a Vault development server). The manager's own login needs
to write policies, create tokens and write the mount.

`homelab converge` delivers each node's token over SSH stdin (never as an
argument) whenever that node has no working Vault session. A token still kept
in the shared document as `FLEET_WORKER_TOKEN_<NODE>` is delivered too, with
the warning `VAULT_WORKER_TOKEN_SHARED`: every worker can read that document,
so issue the worker its own token and remove the field. A password login with
the fleet's shared Vault user on the worker's own terminal happens only with
`converge --vault-password-login`. Without a token the node reports
`VAULT_LOGIN_REQUIRED` and its T3 proxy providers stay unavailable. A node
Vault does not answer reports `VAULT_UNREACHABLE` instead and is given no
token and no prompt: neither would log it in.
`homelab retire --id ID --apply --yes` revokes a worker's token by
its accessor and removes its document and policy.

From then on the node's `personal-worker-auth` timer renews that token and its
`personal-worker-github` timer keeps its GitHub sign-in current
([GitHub](github.md)). It renders no provider configuration: agent profiles
are applied by `sync`. See [Authentication and accounts](authentication.md).

## Ubuntu and remote-work safety

The accepted releases are named once, in `ansible/ubuntu/policy.json`, and
listed in the [support matrix](support-matrix.md). Other releases receive
`UBUNTU_BASELINE_MISMATCH`, and WSL2 and containers
`WORKER_ENVIRONMENT_UNSUPPORTED`; there is no automatic release upgrade or
package downgrade. Package pins are minimums: see the
[worker contract](worker-contract.md#package-pins-and-security-updates). Fleet audits release, packages, service state and dpkg
consistency, declares snapshot sources for managed transactions, and pins its
selected APT packages. Unrelated applications and package sources are preserved.

Power policy masks sleep/hibernate targets and declares logind sleep/lid defaults.
On a physical worker it also sets the recognized restore-after-AC-loss
firmware setting when the firmware exposes one (`powerLossRecovery` in
`ansible/ubuntu/policy.json`, applied by `tasks/power.yml`). The firmware
applies the value at the next boot; the play never reboots. A virtual
machine is left to its provider.
GNOME lock/idle changes apply to the designated user only. Effective running
session/logind behavior still needs a maintenance/reboot acceptance check; writing
a file does not prove logout/reboot survival. The sudoers fragment is validated
with visudo before installation; this user and its agents can administer the
machine.

SSH changes validate the complete configuration before reload and restore the
previous fragments on validation failure. sshd takes keys only and refuses
root (`10-personal-fleet-exposure.conf`, which sorts before an image's own
fragments; `SSH_HARDENING_OVERRIDDEN` when `sshd -T` still shows otherwise).
Existing listeners and socket activation are preserved; unmanaged fragments
require review. The manager makes a **new** strict SSH connection after apply.

### Exposure

Every worker, with a public address or without one, admits inbound traffic
only over loopback and the tailnet (`ansible/ubuntu/tasks/firewall.yml`, the
`inet personal_fleet` nftables table, loaded at boot by
`personal-fleet-firewall.service`). Open beyond it: tailscaled's UDP port,
DHCP replies, ICMP, and what the exposure policy opens. Where Docker is
installed, a published container port is dropped from outside the tailnet
before Docker's own chains see it. Docker's and Tailscale's tables are left to
their owners.

The policy is `exposure` in `fleet.json`, fleet-wide under `worker` and per
worker beside `network`; a field a worker names replaces the fleet-wide one:

```json
"exposure": {
  "publicSsh": false,
  "publicPorts": [{ "protocol": "udp", "port": 51820 }],
  "tailnetOnlyPorts": [{ "protocol": "tcp", "port": 3389 }],
  "otherListeners": "warn"
}
```

`publicSsh` is break-glass access: SSH stays open beyond the tailnet.
Without it the public SSH port closes only when the session running the sync
arrived over the tailnet, after the tailnet path answers a new probe and sshd
a new connection on the tailnet address; a failed verification restores the
previous rules (`FIREWALL_TAILNET_UNVERIFIED`). A session from a public
address, a tailnet that is not up, or a run without a session that finds the
port open keeps it open, and `worker:exposure` reports
`WORKER_PUBLIC_SSH_UNDECLARED` until the manager's SSH alias names the
worker's tailnet name.

`tailnetOnlyPorts` is for a service that cannot bind one address, such as
GNOME Remote Desktop, which listens on every address or not at all. It opens
nothing: the rules already drop the port from outside the tailnet. Each port
gets a rule of its own, marked `tailnet-only`, that drops it for everything
loopback and the tailnet did not accept, the container bridges included, and
that `worker:exposure` reads back from the loaded table. The rule stands
after what the fleet itself needs (tailscaled, DHCP, the SSH port while it
stays open), so naming one of those closes nothing the manager relies on. A
port in both `publicPorts` and `tailnetOnlyPorts` is refused when `fleet.json`
is read, also when one list is the worker's and the other fleet-wide.

`worker:exposure` (on the worker) lists listening sockets and fails on one
bound beyond loopback and the tailnet outside the allow-list (sshd, tailscaled,
the system's DHCP and name-resolution listeners, `publicPorts`), naming the
port and its unit. A fleet service there always fails; anything else warns or
fails by `otherListeners`. What an agent started, such as a development
server, is named apart (`WORKER_AGENT_LISTENER_UNRESTRICTED`, by the
`t3code-<agent>-<id>.scope` T3 starts each agent in), with its own remedy: it
is no fault of a fleet unit and converge does not change it. Nothing the
fleet declares keeps an agent from binding every address; the firewall admits
such a listener only over the tailnet. A listener on a port of
`tailnetOnlyPorts`, whoever started it, passes only while the loaded table
holds the `tailnet-only` rule for that port, and is named in the summary;
without the rule it fails as `WORKER_TAILNET_ONLY_RULE_MISSING`, whatever
`otherListeners` says, until converge has loaded it. The T3
desktop app counts as a fleet service in `t3code-desktop.service` and in the
`app-com.t3tools.T3Code-<pid>.scope` its main process moves into. It serves on
127.0.0.1 only: its exposure (`serverExposureMode` in its desktop settings,
`T3CODE_LAN` in `~/.t3/service.env`) is not a setting T3's administrator
policy can lock, and the running app rewrites its settings, so the unit sets
both to local-only before every start (`ansible/ubuntu/t3-local-only.py`).
converge restarts an app that still listens beyond loopback once it runs
no agent turn, like a release update.
`worker:public-reachability` (from the manager, in `status --workers`)
tries the SSH, T3 and monitoring ports on the public address Tailscale knows
for the worker; it never blocks readiness, because the manager may share the
worker's network. Both are not applicable without an address outside the
tailnet. Closing the public path on a machine with two interfaces still needs
the disposable VM or a real machine to prove.

The manager is the only configuration coordinator. No per-node pull timer is
installed. Manager schedule controls use the existing platform adapter:

```sh
homelab converge --schedule status --json
homelab converge --schedule enable --revision FULL_40_CHARACTER_SHA --apply --yes
homelab converge --schedule pause --apply --yes
homelab converge --schedule resume --revision FULL_40_CHARACTER_SHA --apply --yes
homelab converge --schedule disable --apply --yes
```

These are manager setup/maintenance operations, not per-node commands. Enable
and resume install the exact published CLI version in the managed manager
runtime and start the job in the project that holds `fleet.json`, so each run
follows that project's homelab pin. The interval is `manager.schedule.syncMinutes`,
or 30 minutes. They refuse dirty artifacts and a directory that holds no
`fleet.json`. Pause/disable remove only the manager schedule. Update the
project's pin and run converge once; the next scheduled run follows it.
A scheduled run also reboots a worker whose installed updates are waiting,
and only while that worker runs no agent turn. A run that finds another
sync already going exits without changing anything (`FLEET_SCHEDULE_OVERLAP`).
Linux user scheduling requires lingering; macOS uses
the existing LaunchAgent and requires a user session. Unattended manager boot
acceptance and log-retention configuration remain gates. No node pull scheduler
is installed or necessary.

Sync never reboots a box and never ends a running agent turn. A worker's T3
that must restart for a new provider policy or release is restarted only while
it runs no agent turn; otherwise the restart is pending
(`T3_POLICY_RESTART_PENDING`, `T3_RESTART_PENDING`) and the recovery timer
applies it at the first idle check, or at its deadline (below), which does
end the turns still running. Explicit
maintenance reboot/reconnect orchestration remains an acceptance gate. Kernel,
driver, firmware, hardware and power failures are outside any “never freezes”
promise. Inspect disk/inodes, swap/memory pressure, `systemctl --failed`, and prior
boot journal evidence locally; sanitize it before sharing. Do not enable automatic
reboot-on-pressure or kill active work to obtain a green report.

The pinned T3's (`t3_version` in `mise.toml`) supported administrator policy at `/etc/t3code/policy.json`
disables independent updates and declares the existing managed Codex instance
plus an OpenCode instance for all five gateway models. Fleet reuses the
existing `agents/t3.json` renderer; it does not edit the live settings database.
Native `t3 policy check` validates before installation, and `t3 policy show`
compares staged policy with the running server. A staged policy the running
server has not loaded restarts the T3 desktop app in the same sync;
`T3_POLICY_RESTART_FAILED` means it still did not load afterwards.
Unrelated administrator policy is a conflict requiring a reviewed merge.

## Central provider access

The `https://cli-proxy.example.com` gateway is a singleton service, so it
runs on the manager (`definition.json.services.proxy`). Workers consume that
gateway; no worker gets a separate OAuth-owning proxy. Keep the existing
key/endpoint contract, encrypted recovery and runtime authentication. Moving it
requires fencing the old host before restoring state
([migration](../cliproxy/docs/migration.md)). Fleet never copies identities.

### Agents on every node

Every node (manager and workers) offers the same agents in T3, at the same
versions (pinned in `mise.toml`/`mise.lock`, including the vendor CLIs
`http:grok` and `http:antigravity`), signed in to the same multiplexed proxy
accounts. T3 launches most through a tracked launcher in
`agents/` that injects the shared proxy key from Vault at
launch; nothing is copied between nodes.

| T3 provider                   | T3 driver     | Route                                                             |
| ----------------------------- | ------------- | ----------------------------------------------------------------- |
| `Claude <account email>`      | `claudeAgent` | One per Claude account on the proxy (`claude-proxy`)              |
| `Codex <account email>`       | `codex`       | One per Codex account on the proxy (`codex-proxy.ts`)             |
| `AntiGravity <account email>` | `antigravity` | One per Antigravity account on the proxy (`antigravity-proxy.ts`) |
| `Grok CLI Proxy`              | `grok`        | Pooled: Grok Build custom model, `env_key` (`grok-proxy.ts`)      |
| `OpenCode CLI Proxy`          | `opencode`    | Pooled accounts and Muse via OpenCode (`opencode-proxy.ts`)       |

**Ansible applies, TypeScript measures.** On a worker the T3 lifecycle is
declared in playbooks: `t3-policy.yml` stages the provider policy and restarts
a running T3 that has not loaded it, `t3-desktop.yml` installs the app, retires
the former headless server and starts it, and `t3-route.yml` publishes the
private tailnet route when port 443 has no owner. The TypeScript around them
only refuses conflicts and reports what it observes afterwards. Each sync also
prunes old revision checkouts on the worker, keeping two: the new one and the
one T3 launches from, or the most recent other when they are the same.

Full sync immediately restarts a worker desktop to load updated preferences,
policy or a new release, even during an agent turn. The recovery timer still
applies its idle and deadline policy between syncs. A pending proxy
update is installed even when it recreates the gateway. The manager finishes before the workers
start, so they are verified against the updated proxy. `--dry-run` previews.

**Accounts are never listed in this repository.** The proxy's credential files
are the only source of truth: every sync gives each Claude, Codex and
Antigravity credential the model prefix `<type>-<email>`
(`cliproxy/scripts/accounts.py`, applied through the proxy's own
API), so the proxy's model list names every signed-in account. Each node reads
that list with its own proxy key and offers one provider per account, so all
machines list the same providers. Signing an account in or out on the proxy
(`homelab proxy add-account PROVIDER`, or the dashboard) changes T3 on the
next `sync`; an unreachable proxy fails the check and changes nothing.

A provider is pinned to its account: T3 sets `WS_AGENT_ACCOUNT` and the
launcher routes every request to `<type>-<email>/<model>`. Claude and Codex
send whichever model is picked, so their launcher runs a loopback relay
(`account-relay.ts`, alive only while that agent runs) that adds the prefix;
Antigravity names its model in the Gemini request path, where the same relay
adds it. Requests without a prefix (Grok, the pooled OpenCode provider, health
checks) still use the whole pool, fill-first. Cursor is not part of the
proxy (its backend cannot be proxied). Every node still installs the same
`cursor-agent` CLI (`http:cursor-agent` in `mise.toml`); its login stays on
that machine. Native Muse Code is not used: it only
talks to Meta's own catalog endpoint, so Muse models run through OpenCode.

### Checkout project actions

`bash bootstrap/project-action.sh converge` warms the shared toolchain
and passes the current checkout HEAD as the exact revision to the existing approval
flow. Extra arguments such as `--dry-run` are forwarded. The manager can bundle
committed objects from this canonical local repository, including unpublished
commits; dirty working files are never transferred. Review and commit desired
changes before approving deployment. The Ubuntu baseline now owns the native
Docker engine, Compose and Buildx on every enrolled Linux workstation, preserving
third-party engine ownership conflicts and existing running workloads. Workstation
launcher/link convergence is part of the node apply, with credentials still checked
separately. A dependency receipt proves frozen installation inputs only.

### Disk GC

Every node runs the same collector, `ansible/ubuntu/disk-gc.py`, with the
values of `resourceSafety` in `ansible/ubuntu/policy.json`: a worker as
`personal-fleet-disk-gc.timer` (as root, acting as the development user where
it touches the user's files), the manager as the launchd job
`dev.homelab.disk-gc` that `ansible/macos/manager.yml` installs (as the user,
from a copy outside every revision; macOS has no `/proc`, so `lsof` names the
directories processes run in, and a run that cannot list them removes nothing
a process could be using). On the manager it also trims `~/Library/Caches`,
and its pressure mode starts where `manager:disk` warns
(`disk.warnFreeMiB` in `ansible/macos/policy.json`).

On workers the collector recognizes Bun’s native-package extraction layout under
the host temporary directories. It requires the nonce and package-name suffix,
a matching package manifest and an executable ELF file. Recent, open, mounted,
linked or foreign-owned entries are kept. The GC report includes the reclaimed
space in `categoriesMiB.package_staging`. Its `pnpmStores` field records the
native prune result for each store generation, including generations for which
no compatible installed pnpm was found.

It limits Docker build cache to a share of the root disk. Under pressure it
also prunes unused images, build cache and anonymous dangling volumes. It
trims older children of the development user's cache directories, excluding
the fleet, mise and package stores. pnpm, npm, Bun and uv prune their own
stores when over budget or under pressure, and `mise prune` removes tool
versions no configuration names. It keeps two homelab checkouts under
`revisions/` and `manager-runs/` (`diskGcCheckoutsKept`): the one
`fleet/current` points at and the most recently used other, never one a
process runs in. Entries of `~/.t3/scratch` nothing was written in for 24
hours go (`diskGcExpireHours`). Idle worktrees qualify sooner under pressure
and Git still verifies that their work is saved. The final journal event
reports reclaimed MiB by category, and the run leaves a report
(`diskGcReport` on a worker, `diskGc.report` on the manager) that
`ubuntu:disk-gc` and `manager:disk-gc` read: the last run, what it reclaimed
by category, and what the worktrees, the package stores and the tool installs
hold, with the share that is hardlinked.

On workers the timer also expires old files in recognized Jest, Node compile,
Metro and tsx caches under the host `/var/tmp`. The process checks open files,
working directories and memory mappings before the development user removes
files. The usual idle period shortens under disk pressure. When mise’s cache
exceeds `diskGcMiseCacheMiB` or the disk is under pressure, mise prunes
its own cache using that idle period. The report records these passes under
`host_temp` and `mise_cache`.

`storage.disposable` in `fleet.json` chooses the policy of every node, workers
and manager:

| What                                     | Default (`false`)                                    | Disposable (`true`, `diskGcDisposable`)                                                                                        |
| ---------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Runs                                     | hourly                                               | every 15 minutes                                                                                                               |
| Agent worktree removed after             | 30 days idle (`diskGcWorktreeIdleDays`)              | 6 hours idle                                                                                                                   |
| Uncommitted, untracked or unpushed work  | keeps the worktree                                   | keeps it only until the WIP guard saved it to a recovery ref after the worktree's last change                                  |
| Branch deleted on its remote, or merged  | no effect                                            | the worktree goes at once, whatever its age (deleted: every commit was on the remote branch; merged: work was committed on it) |
| Ignored build output of an idle checkout | after 7 days (`diskGcIdleDays`)                      | after 6 hours                                                                                                                  |
| Unused Docker images and build cache     | older than 168 hours; build cache kept to 5% of disk | all of it, every run                                                                                                           |
| Pressure mode                            | below the `diskGcPressure` threshold of the disk     | also above `storage.targetUsedPercent` effective disk use (default 60%, excluding reserved blocks from available capacity)     |

A worktree a process runs in is kept by both, and so is its branch: only the
worktree goes. A pull request closed without its branch being deleted is not
detected; the worktree goes once it is idle and its work is saved.

### Shared package stores

Installs link packages from one store per machine instead of copying them:
the global mise configuration (`[env]` in `mise.toml`) sets pnpm's
`store-dir` to `~/.local/share/pnpm/store` with `package-import-method=auto`
(hardlinks on ext4, clones on APFS) and `prefer-offline`, so installing into
a new worktree takes what the store holds without a download; Bun keeps one
cache at `~/.bun/install/cache` and links from it by default (hardlinks on
Linux, clonefile on macOS). npm cannot link, so it is left alone. Hardlinks
cannot cross filesystems: `ubuntu:disk-gc` and `manager:disk-gc` warn
`PACKAGE_STORE_OTHER_FILESYSTEM` when a store and the worktrees are on
different ones.

### Manager keychain

When a worker starts a sync and the macOS login keychain requires interaction,
the Git and GitHub checks fail with `GITHUB_KEYCHAIN_INACCESSIBLE`. A
configured helper without a usable credential reports
`GIT_CREDENTIAL_UNAVAILABLE`.

For a worker-initiated sync with the manager's desktop credentials, first run
`homelab converge --schedule enable --apply --yes` in the signed-in manager
session with the desired release. Confirm its scheduled run can read the fleet
state and passes both the GitHub principal and Git credential checks. From a
worker with verified SSH access, trigger that same manager-owned job:

```sh
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes "$manager" \
  'launchctl kickstart "gui/$(id -u)/personal-fleet-sync"'
```

Here `manager` names the enrolled manager account and tailnet address.
`kickstart` starts the job asynchronously. Check the new run's timestamp,
revision and result with `homelab converge --schedule status`. The schedule
uses its installed revision and options. Keep the manager desktop signed in.

### Native Tailscale SSH

Set `nativeSsh` to true for a fleet with an open-source macOS tailscaled
manager, passwordless authorization for changing its Tailscale preferences,
and explicit tailnet SSH accept rules in both directions. Enroll with ordinary
verified OpenSSH first. The first adoption checks the existing account and
host key in each direction, then verifies port 22 with SSH authentication
methods disabled so only native tailnet authorization can succeed. A worker
arms a local rollback timer during adoption. Each sync repeats the checks.

### GNOME desktop sharing

Set `screenSharing` to `{"port":3389}` on a desktop worker with a declared
network. Set its `rdp-password-<worker-id>` in the fleet secrets provider
(for Vault, configure the `rdp-password` location and use its per-worker
field). When adopting an existing desktop, use its current password. In
Windows App enter the worker's declared tailnet name and port, its declared
network user and that password. Compare the certificate fingerprint shown
by the client with the worker certificate in `check --workers --json`.

The worker seals the password with systemd credentials and publishes the RDP
item in the volatile session keyring at startup. Its encrypted login keyring
can stay locked. The desktop service shares the existing primary display.
The manager checks pre-authentication negotiation and the certificate.
A client login is needed to confirm authenticated control.

### Shared Codex providers and shell tool memory

A Codex app-server can serve many T3 threads. Its scope therefore has no
single-tool hard cap; the combined agent slice still has its hard memory and
swap limits. A 1 GiB provider reserve protects its working memory. The pressure
guard never kills that shared scope to relieve CPU or I/O pressure.

On Ubuntu, managed Codex launchers set `shell_environment_policy.set.BASH_ENV`
to the fleet's tracked Bash startup hook. Each noninteractive Bash tool command
is re-executed in a `homelab-tool-*.scope` under the combined agent slice, with
its own memory cap of up to 4 GiB, 512 MiB swap cap and `OOMPolicy=stop`. Nested shells
stay in that tool's cap. An oversized tool fails without killing the provider.
The hook preserves shell arguments, stdin/stdout and exit status. Cancellation
stops its tool scope. The managed Python helper and budget are installed by
Ansible, not generated by a launcher.

Before creating a tool scope, a worker-wide lock serializes admission. The
helper checks host available memory and every ancestor cgroup's remaining
hard-limit headroom, subtracts unused reservations for already admitted tools,
and requires a further reserve of up to 2 GiB. On small workers, the
reserve and provider allowance each use at most a quarter of the agent slice,
and the tool cap shrinks to fit the remaining half. It refuses excess demand with
`AGENT_TOOL_REFUSED` and exit 75; finish jobs or move work to another worker
before retrying. It fails closed when it cannot measure admission. This is a
bounded supported workload envelope, not a guarantee for unlimited work.

Each tool scope is also slowed before it is killed and bounded in CPU:
`MemoryHigh` is `agentTool.highPercent` of its cap, and `CPUQuota` is
`agentCpu.toolPercentOfCores` of the worker's cores (never under one CPU). Each
agent scope (`t3code-*.scope`) has the same `MemoryHigh` below its
`MemoryMax` (`agentMemoryHigh`, `agentMemoryMax`) and a `CPUQuota` of
`agentCpu.scopePercentOfCores` of the cores, and all agents together leave
`agentCpu.reservedCpus` cores to T3 and the system (the quota of
`app-t3code-agents.slice`). A tool that is killed for memory is reported to the
agent, which reads one of these lines on its stderr, and the kill is recorded in
`~/.local/state/personal/agent-oom.ndjson` (time, program name and cap, never the
arguments):

- `AGENT_TOOL_OOM_KILLED`: the kernel killed the tool because it used more than
  the memory cap of its scope. The line names the tool and the cap. Start fewer
  parallel jobs (`TURBO_CONCURRENCY`, `gradle --max-workers`, `bun test --concurrency`)
  and run it again.
- `AGENT_TOOL_KILLED`: the tool ended with SIGKILL and the scope's memory events
  do not say why. If memory was the cause its cap was the one named.

The tool also starts with defaults for its parallelism, from the cores its quota
allows shared by the agents that run (`TURBO_CONCURRENCY`, `UV_THREADPOOL_SIZE`,
and `-Dorg.gradle.workers.max` in `GRADLE_OPTS`); a value the agent set is kept.

Known heavy tools (`heavyTools.names`: gradle, turbo, tsc, biome, `bun test`,
ansible-playbook) are sent through a worker-wide queue by exported shell
functions, and `homelab-heavy COMMAND ...` queues any other command. There is
one slot per `heavyTools.coresPerSlot` cores. A tool that finds no slot, or a
worker whose CPU or I/O pressure is above `heavyTools.pressureThreshold`
percent, waits in the queue and says so instead of failing or hanging:

- `HEAVY_QUEUED`: the tool waits for a slot (how many are busy).
- `HEAVY_WAITING`: repeated every `heavyTools.reportEverySeconds`.
- `HEAVY_ADMITTED`: the slot was taken after the wait named.
- `HEAVY_QUEUE_TIMEOUT`: after `heavyTools.maxWaitSeconds` the tool runs anyway,
  because a queue that never ends is a silent hang. The worker is overloaded.

A slot is held by `homelab-heavy` only, never by the tool or the daemons it starts.
`worker:agent-oom` reports what the kernel killed inside agent scopes.

`homelab converge --no-restart-busy` defers a T3 restart until idle, subject
to the existing 24 hour recovery deadline. Use it when running a rollout from
a T3 session. The flag survives worker-to-manager hand-off.

Convergence removes stale Codex scope property overrides and reloads the user
manager without restarting providers. Existing provider processes load the new
shell policy on their next launch; drain their turns before recycling a shared
provider. Do not restart T3 while relying on an agent inside it. Confirm a new
shell command's `/proc/self/cgroup` names a `homelab-tool-*.scope` before resuming
heavy work. The isolation covers Bash shell tools; explicit alternative shells,
non-shell native operations and manually detached named services are outside
that hook. Keep those separately bounded. `worker:pressure-events` reports
kernel shared-provider OOM kills as well as pressure guard and oomd activity.

Run `HOMELAB_TEST_SYSTEMD=1 python3 -B -m unittest discover -s
ansible/ubuntu/tests -p test_agent_tool.py` on a Linux development worker for a
small disposable-scope check of arguments, exit status, runaway containment and
provider survival. No production unit is stopped by that check.
