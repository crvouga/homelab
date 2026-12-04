# Disposable Ubuntu reliability tests

Run from the repository root on Linux amd64 with Docker, KVM, the pinned Bun,
network access to the official release archives, and enough disk for a 24 GiB
sparse guest. The guest is the minimum worker (`sizing.minimumWorker` in
`ansible/ubuntu/policy.json`): 2 CPUs, 4 GiB of memory, a 24 GiB disk. This uses an isolated Ubuntu 26.04 VM; it never targets fleet hosts.
The test image is tooling, not a replacement OS image for development machines.

One command runs either test, the way the Ubuntu VM workflow runs it weekly
and before every release:

```sh
bun ansible/ubuntu/tests/run-vm.ts baseline    # the baseline tests below
bun ansible/ubuntu/tests/run-vm.ts bootstrap   # the full SSH bootstrap of HEAD
```

By hand:

```sh
fleet_test_dir=$(mktemp -d)
mkdir -p "$fleet_test_dir/vm" "$fleet_test_dir/verification"
docker build -t personal-fleet-test-tools ansible/ubuntu/tests
bun build ansible/ubuntu/tests/runtime-check.ts --compile --outfile "$fleet_test_dir/verification/verify"
docker run --rm --device /dev/kvm \
  -v "$PWD:/workspace:ro" \
  -v "$fleet_test_dir/vm:/artifacts" \
  -v "$fleet_test_dir/verification:/verification:ro" \
  personal-fleet-test-tools
```

Add `-e FLEET_TEST_DESKTOP=1` to run the desktop recovery scenario.
It starts from a headless worker, installs a graphical desktop in the
guest, and checks auto-login and recovery on QEMU's virtual display.
The Ubuntu VM workflow's desktop option runs this scenario in a separate
job alongside baseline and bootstrap, each with a 30-minute limit.

The harness downloads the T3 release `mise.toml` pins (the server archive and,
for the desktop session, the desktop package) and verifies the Ubuntu image
and both T3 artifacts against their pinned checksums before use. It generates
fixture SSH identities, trusts only that explicit host key, and uses QEMU's
private forwarded SSH port. It does not mount host credentials, host networking,
the Docker socket, or production application data. All VM logs and fixture keys
remain under the private temporary directory; do not publish that directory.
The runner keeps private artifacts under `~/homelab-vm-evidence/`, outside
the disposable cache cleaned by worker policy. Remove them after diagnosis.
The quiet memory session runs until the observer cleans it up, so slow reclaim
cannot expire its lifetime and masquerade as a pressure kill. Successful hard-cap
containment records the effective OOM policy and child result in
`memory-containment.log`; availability failures retain separate service/journal evidence.
Every run requires a new artifact directory. A directory with an existing
guest disk is refused before boot: a partially modified guest is not a known
fixture. The immutable Ubuntu base image may be copied into a new directory,
but never the guest disk or seed. VM termination is bounded after a failure.

Commit fixture changes before running. The runner checks the host's Bun
against `mise.toml`, Docker access, Git and KVM, then archives committed HEAD
and records the revision and tooling image ID in `vm/setup.json`. It checks
the compiled observer against that same clean revision. The VM mounts the
archive, rather than the live checkout, and uses an explicit Python
entrypoint. The created container holds the image while isolated setup
tests run, so image pruning cannot replace its tooling.

On the guest, the fixture play checks its disposable marker, disables future
APT timers, and waits up to fifteen minutes for existing package transactions
to finish. It never removes locks or kills package transactions. The normal
baseline repairs interrupted package state. Immediately before memory
verification, read-only gates require the fixture files and observer, idle
and clean package state, zram, the memory controller, and T3's active service
and responding local API. `memory-readiness.json` records those gates.
A failed gate is a setup failure; no memory workload is started. Fix the
setup and use a new artifact directory instead of retrying that guest.

The tracked test covers:

- Real Ansible baseline application, a second no-change application, validated
  sudoers, sleep masks, lingering, fresh SSH after reboot, and preserved work.
- Injected owned SSH/power drift repaired by the unchanged source baseline,
  followed by a no-change run. A capacity-policy fault refuses changes without
  filling the disk or killing user work.
- A tailnet-only port (`exposure.tailnetOnlyPorts`) declared to the baseline
  beside a public one: the table the play loaded, and the one
  `personal-fleet-firewall.service` loaded after the reboot, drops that port
  under the `tailnet-only` mark. With a fixture service listening on every
  address, the production `worker:exposure` check passes and names the
  listener; it warns of the same listener when the port is not declared, and
  fails with `WORKER_TAILNET_ONLY_RULE_MISSING` for a declared port no loaded
  rule holds. The guest has no tailnet and keeps SSH open, so the check is
  told `publicSsh` to pass and fails with only `WORKER_PUBLIC_SSH_UNDECLARED`
  otherwise. Loopback reaches the service, and a connection that arrives on
  the guest's network interface does not, while the public port beside it
  answers. The table's default policy would close the port there alone: that
  the rule also closes it to containers, and that the tailnet reaches it, are
  **not** shown here.
- The headless session on a stock server image with no display manager:
  `t3-headless.yml` runs the pinned T3 server as a lingering user service, a
  second run changes nothing and keeps its PID, a killed server process is
  restarted by its unit, a stopped server is started by the recovery timer
  within its bound (one minute plus one run of the health script), and after
  a reboot the server was started before anyone logged in, with `~/.t3` kept
  and the administrator policy loaded. The listener sits in the unit's own
  cgroup with its CPU, I/O (after a boot) and memory reserve. A scope started
  with the environment of the server's own process (`systemd-run --user
--scope --slice=app-t3code-agents.slice`, as T3 starts an agent) lands in
  the agents slice the pressure guard watches, under the managed `memory.high`,
  and survives a restart of the server. The baseline apply selects the `web`
  tool profile, and the pinned headless browser it installs loads a page with
  the server's environment and no display. The pinned CLI mints a pairing code
  for the manager, as `homelab` asks it over SSH. The idle probe reads the
  server's state database. After an unclean power cycle on the same disk,
  the loopback API answers on a new boot, the production readiness probe
  records a time within the declared boot limit, and T3 state is preserved.
- With `FLEET_TEST_DESKTOP=1`, the desktop session: the same worker switched
  to `t3-desktop.yml` keeps `~/.t3` and loses the server's unit, the desktop
  app runs in the auto-login session after a reboot, and a stopped app is
  started by the recovery timer. A separately launched desktop keeps its
  listener while busy and hands it to the managed service when idle. Repeated
  applies preserve the healthy PID. A FreeRDP client controls the existing
  desktop after a clean reboot and an unclean power cycle with the login
  keyring locked. The disposable account disables the XDG Secret portal for
  this part of the test because an Electron app-key request blocks GNOME
  Keyring's service while it waits for the login password. GNOME Remote Desktop
  still reads its real credential from the session collection. The desktop
  power cycle checks the same live API and production readiness evidence. The
  manager's TLS probe runs between two pointer movements on the same
  authenticated session.
- Pinned stock Beszel hub, missing native Docker/Compose installation, repeated
  no-op, and container restart after reboot.
- Native Beszel agent installation through the production private-variable-file
  adapter, repeated no-op with unchanged PID, bounded crash recovery, and reboot.
  Injected nonsecret connection-setting drift is repaired by the production owner,
  followed by another no-change application.
  Its fixture hub deliberately resolves to guest loopback with no HTTPS listener.
  This proves failure isolation and service lifecycle, **not** authenticated metrics.
- The production boot-policy observer compiled into a disposable test executable
  and run after the guest reboot. That executable is never a deployed service.

Separately, `python3 ansible/monitoring/tests/upstream.py` runs real
pinned Beszel binaries with a disposable loopback hub. It checks supported account
and enrollment APIs, authenticated metrics, preserved registration/fingerprint,
and the supported backup/restore API. It uses no production accounts.

These tests do not prove multi-target manager bootstrap, intended-tailnet
connectivity, private TLS reachability, paired T3 execution, live provider accounts,
off-host disaster recovery, or every hardware/desktop configuration. Track those
separately in Fleet's acceptance issues. Never replace missing evidence with a
mocked pass, or run destructive fault injection against a live development box.

## Full SSH source/tool bootstrap

This opt-in variant calls the production `bootstrapRemote` transport against a
fresh guest. It removes the image's preinstalled Git **inside the disposable VM**
and asserts that Node, Bun, mise and Git are absent. It transfers a Git bundle at
one exact commit, runs the shared installer, requires a passing Ubuntu baseline,
and checks that a missing account roster prevents T3 installation while Git
converges. A local HTTPS roster unblocks the retry. Repeat, drift repair and
post-repair applies check the T3 process, installed Bun, Git signing identity,
SSH identity, managed files and preserved work.
Missing Tailscale/provider credentials and paired T3 acceptance remain incomplete.
The test does not convert those failures into full fleet readiness.

Use a fresh private directory on a disk with at least 20 GiB free (the guest is a
64 GiB sparse disk; do not use a small `/tmp` tmpfs). The tested commit must contain
the implementation. Uncommitted edits are not included in the bundle.

```sh
fleet_test_dir=$(mktemp -d "$HOME/.cache/fleet-bootstrap.XXXXXX")
mkdir -p "$fleet_test_dir/vm" "$fleet_test_dir/source" "$fleet_test_dir/verification"
git rev-parse HEAD > "$fleet_test_dir/source/revision"
git bundle create "$fleet_test_dir/source/source.bundle" HEAD
git show HEAD:bootstrap/fleet-remote-bootstrap.sh > "$fleet_test_dir/source/bootstrap.sh"
bun build ansible/ubuntu/tests/bootstrap-check.ts --compile --outfile "$fleet_test_dir/verification/bootstrap"
docker run --rm --device /dev/kvm \
  -v "$PWD:/workspace:ro" \
  -v "$fleet_test_dir/vm:/artifacts" \
  -v "$fleet_test_dir/source:/bootstrap:ro" \
  -v "$fleet_test_dir/verification:/verification:ro" \
  personal-fleet-test-tools
```

Inspect `bootstrap-result.json` and `bootstrap-repeat-result.json` for redacted
phase evidence. A failed assertion preserves the guest disk for diagnosis and
terminates the VM. Keep fixture keys and raw diagnostic logs private. This is a
single-target production transport test; multi-target promotion and manager
restart/interruption scenarios remain separate gates.

## A fresh machine over SSH (any host with Docker)

The fastest check that a brand-new worker needs nothing but SSH and sudo is a
feature, [`features/fresh-box`](../../../features/fresh-box/fresh-box.feature).
It runs on amd64 and arm64 (including a Mac with Docker Desktop), needs no KVM,
takes about three minutes, and runs on every pull request:

```sh
HOMELAB_TEST_FRESH_BOX=1 bun test features/fresh-box
```

It starts a disposable Ubuntu 26.04 container whose only extras are an SSH
server, a non-root user and `sudo` (it asserts Git, curl, Python, Ansible,
mise, Bun and Node are absent). It authorizes a new key, trusts the machine's
host key, and sends the committed `HEAD` through the production
`prepareBootstrap` and `bootstrapRemote` code over a real SSH connection with
the production options. It passes when the machine reaches node convergence
with the commit, the pinned toolchain, the exact operating system packages and
the fleet configuration in place, and when a second run transfers nothing and
finishes within two minutes. `HOMELAB_TEST_FRESH_BOX=keep` leaves the
container for inspection.

A container has no systemd, desktop session, Tailscale or Vault login, so the
node checks that need them (baseline services, T3, provider accounts) are
printed, not asserted; the VM tests above cover the OS baseline and T3.
Uncommitted edits are not part of the tested revision.

## Load soak

`FLEET_SOAK_SECONDS=1200 bun ansible/ubuntu/tests/run-vm.ts baseline` replaces
the rest of the baseline run with the load soak: after the headless T3 server
is installed (and the desktop app, with `FLEET_TEST_DESKTOP=1`), agent scopes
start heavy CPU, memory and I/O jobs over 72 worktrees (some with large
untracked trees) while `wip-guard`, the disk GC and the recovery timer run, and
the T3 local API is probed every second. It fails on an unanswered probe or one
above two seconds, a restart by the watchdog, or a stop that needed SIGKILL.
The probe series and the pressure are saved as `soak-*.ndjson` in the artifact
directory. `.github/workflows/soak.yml` runs it every night and for a change
under `ansible/ubuntu/`. `soak_fixture.py` holds what runs in the guest and how
the result is judged, and is tested without a machine (`test_vm_fixture.py`).
