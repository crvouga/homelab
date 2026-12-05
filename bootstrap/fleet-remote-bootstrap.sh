#!/bin/sh
# Executed over strict SSH from the selected verified Git revision. stdin is
# one line holding the base64 fleet configuration (empty when there is none),
# one line holding a single-use tailnet enrolment key (empty when there is
# none), then the base64 Git bundle (nothing in cached mode). All executable
# content remains in this tracked source. The Ubuntu releases workers may run are
# named once, in ansible/ubuntu/policy.json; the manager passes them in.
set -eu
umask 077
revision=$1
bundle_sha=$2
node=$3
source_mode=${4:-transfer}
releases=${5:-}
# Whether a worker's T3 restarts while agent turns run (converge
# --restart-busy); an older manager passes nothing and turns are kept.
t3_restart=${6:-keep-turns}
# Whether the toolchain bootstrap installs the mise this revision pins even
# when the worker runs a newer one (converge --allow-mise-downgrade);
# without it a newer mise is kept.
mise_downgrade=${7:-}
case "$source_mode" in cached|transfer) ;; *) exit 2;; esac
case "$mise_downgrade" in ''|allow-mise-downgrade) ;; *) exit 2;; esac
case "$t3_restart" in keep-turns|restart-busy) ;; *) exit 2;; esac
case "$releases" in *[!0-9.\ ]*|'') exit 2;; esac
case "$revision" in *[!a-f0-9]*|'') exit 2;; esac
[ "${#revision}" = 40 ] || exit 2
case "$bundle_sha" in *[!a-f0-9]*|'') exit 2;; esac
[ "${#bundle_sha}" = 64 ] || exit 2
case "$node" in *[!a-z0-9-]*|'') exit 2;; esac
phase=bootstrap
bundle=''
code=0
apt_log=''
failure_code=REMOTE_BOOTSTRAP_INCOMPLETE
# How long a machine's own first boot (cloud-init) may still run, in seconds.
first_boot_wait=900
die() { failure_code=$1; exit 1; }
# failure-report: begin
# How a failure is reported. The manager also runs these lines by themselves,
# before it changes anything, to report what a later step of this script
# would refuse (src/worker-configuration-copy.ts): they only print.
# One remedy per failure: what the operator does next. Never raw output.
remedy() {
  case "$1" in
    FLEET_REMOTE_LOCKED) echo 'Another fleet operation holds this machine. Wait for it to finish; rerun converge afterwards. Never remove the lock while its holder runs.';;
    ROOT_DEVELOPMENT_USER_REJECTED) echo 'Connect as the non-root developer account the fleet configuration names (workers[].network.user). With that account declared, converge creates it once over the root login (ansible/ubuntu/worker-account.yml) and continues as it.';;
    FIRST_BOOT_PENDING) echo 'The machine is still finishing its first boot (cloud-init). Nothing was changed; rerun converge in a few minutes.';;
    FIRST_BOOT_FAILED) echo 'The first boot of the machine (cloud-init) ended in an error, so it is half-provisioned and was not converged. Read cloud-init status --long on the worker, fix the image or its user data, and recreate the machine.';;
    TAILNET_KEY_INVALID|TAILNET_KEY_DELIVERY_FAILED) echo 'The single-use tailnet key could not be handed to the worker. Rerun converge; it mints a new one. The worker needs passwordless sudo to receive it.';;
    UBUNTU_BASELINE_MISMATCH|UBUNTU_ARCHITECTURE_UNSUPPORTED|PLATFORM_UNSUPPORTED) echo 'Workers run an Ubuntu release docs/support-matrix.md lists, on x86_64 or aarch64. Reinstall the machine; converge never upgrades an operating system.';;
    WORKER_ENVIRONMENT_UNSUPPORTED) echo 'WSL2 is not a worker. Run the worker on a physical or virtual machine of its own (docs/support-matrix.md).';;
    FLEET_STATE_PATH_UNSAFE) echo 'A fleet state directory under ~/.local/share/personal is a symbolic link. Replace it with a real directory.';;
    BOOTSTRAP_CAPACITY_UNVERIFIED|BOOTSTRAP_DISK_CAPACITY_REQUIRED) echo 'Free at least 2 GiB and 50000 inodes on the home file system, then rerun converge.';;
    SOURCE_DIGEST_MISMATCH) echo 'The bundle changed in transit. Rerun converge; if it repeats, check the SSH route.';;
    SUDO_AUTHORIZATION_REQUIRED) echo 'Grant the developer account passwordless sudo, or run converge interactively once to authorize it.';;
    APT_LOCK_CONTENDED) echo 'Another package operation held the APT lock past the bounded wait. Let it finish (it is never killed), then rerun converge.';;
    APT_DNS_UNAVAILABLE) echo 'The worker cannot resolve the Ubuntu archive. Restore its DNS, then rerun converge.';;
    APT_REPOSITORY_UNAVAILABLE) echo 'The Ubuntu archive could not be reached. Check the network or archive status, then rerun converge.';;
    APT_DISK_FULL) echo 'Package installation ran out of disk space. Free space under /var and /usr, then rerun converge.';;
    DPKG_INTERRUPTED) echo 'An interrupted package installation could not be finished: dpkg --configure -a, run once and bounded, left the package database inconsistent. Read sudo dpkg --audit on the worker, repair the packages it names, then rerun converge.';;
    APT_UPDATE_FAILED|APT_INSTALL_FAILED|APT_UPDATE_TIMEOUT|APT_INSTALL_TIMEOUT) echo 'Run sudo apt-get update and install the bootstrap packages by hand to see the error, then rerun converge.';;
    SOURCE_CACHE_CHANGED|SOURCE_STATUS_FAILED|SOURCE_CHECKOUT_CONFLICT) echo 'The fleet-owned checkout of this revision holds changes converge did not make. Inspect and remove that revisions directory, then rerun converge.';;
    FLEET_CONFIGURATION_COPY_CHANGED) echo 'The copy of the fleet configuration on this worker (~/.config/homelab/fleet.json) was edited there since converge last wrote it, so it was not replaced and nothing was installed. A worker takes its configuration from the manager: make the change in the fleet.json the fleet is synced from, then delete the copy on this worker (rm ~/.config/homelab/fleet.json) and rerun converge.';;
    CONFIGURATION_INSTALL_FAILED) echo 'The fleet configuration could not be written under ~/.config/homelab. Check that directory, then rerun converge.';;
    TOOLCHAIN_*) echo 'The pinned toolchain did not converge. Rerun converge; it resumes where it stopped. If it repeats, run homelab check --node for this worker.';;
    *) echo 'Inspect the remote operation lock and rerun the approved revision. No success receipt advanced.';;
  esac
}
fail() {
  printf '{"version":1,"checks":[{"id":"bootstrap:%s","status":"fail","summary":"%s","remedy":{"action":"%s"}}]}\n' "$phase" "$failure_code" "$(remedy "$failure_code")"
}
# failure-report: end
# apt-failure: begin
# Names an APT failure by the fixed messages of the pinned Ubuntu release.
apt_failure() {
  if [ "${2:-0}" = 124 ]; then
    case "$1" in
      APT_UPDATE_FAILED) die APT_UPDATE_TIMEOUT;;
      APT_INSTALL_FAILED) die APT_INSTALL_TIMEOUT;;
    esac
  fi
  # APT names a held lock in several ways: with the process that holds it,
  # without one (it could not read the holder), or in dpkg's own words.
  if grep -qE 'Could not get lock|Unable to acquire the dpkg frontend lock|Unable to lock the administration directory|locked by another process' "$apt_log" 2>/dev/null; then die APT_LOCK_CONTENDED
  elif grep -q 'No space left on device' "$apt_log" 2>/dev/null; then die APT_DISK_FULL
  elif grep -qE 'Temporary failure resolving|Could not resolve' "$apt_log" 2>/dev/null; then die APT_DNS_UNAVAILABLE
  elif grep -qE 'Failed to fetch|Unable to connect|Connection failed|Unable to locate package' "$apt_log" 2>/dev/null; then die APT_REPOSITORY_UNAVAILABLE
  elif grep -q 'dpkg was interrupted' "$apt_log" 2>/dev/null; then die DPKG_INTERRUPTED
  else die "$1"
  fi
}
# apt-failure: end
trap 'code=$?; [ -z "$bundle" ] || rm -f -- "$bundle"; [ -z "$apt_log" ] || rm -f -- "$apt_log"; if [ "$code" != 0 ]; then fail; fi' EXIT
# Preserve the lock holder if its SSH channel disappears mid-install.
trap '' HUP
trap 'exit 1' INT TERM
# No shell startup assumptions, and no implicit root development user.
[ "$(id -u)" != 0 ] || die ROOT_DEVELOPMENT_USER_REJECTED
# Workers are the Ubuntu releases the policy accepts (docs/support-matrix.md).
[ "$(uname -s)" = Linux ] || die PLATFORM_UNSUPPORTED
# shellcheck source=/dev/null
. /etc/os-release
[ "$ID" = ubuntu ] || die UBUNTU_BASELINE_MISMATCH
case " $releases " in *" $VERSION_ID "*) ;; *) die UBUNTU_BASELINE_MISMATCH;; esac
case "$(uname -m)" in x86_64|aarch64) ;; *) die UBUNTU_ARCHITECTURE_UNSUPPORTED;; esac
! grep -qiE 'microsoft|wsl' /proc/sys/kernel/osrelease 2>/dev/null || die WORKER_ENVIRONMENT_UNSUPPORTED
root="$HOME/.local/share/personal/fleet"
# Refuse symlinked state roots rather than allowing writes through them.
for path in "$HOME/.local" "$HOME/.local/share" "$HOME/.local/share/personal" "$root"; do
  [ ! -L "$path" ] || die FLEET_STATE_PATH_UNSAFE
done
mkdir -p "$root"
phase=lock
[ ! -L "$root/remote-operation.lock" ] || exit 1
exec 9>"$root/remote-operation.lock"
# The lock follows this shell's open descriptor and is released when it exits.
# A manager that looks whether the lock is held takes it for an instant
# (OPERATION_PROBE in src/remote-operation.ts), so the lock is waited for
# briefly: only an operation that keeps it refuses this one. By then that
# operation has written its record, and the refused run can follow it.
flock -w 5 9 || die FLEET_REMOTE_LOCKED
# The operation record: a manager that lost its session reads it to follow
# this operation to its end instead of starting another (see
# src/remote-operation.ts). The result of the last operation is beside it.
started=$(date +%s)
result="$root/remote-operation-result.json"
[ ! -L "$root/remote-operation.json" ] && [ ! -L "$result" ] || die FLEET_STATE_PATH_UNSAFE
rm -f -- "$result"
operation() {
  printf '{"version":1,"pid":%s,"revision":"%s","node":"%s","started":%s,"phase":"%s"%s}\n' "$$" "$revision" "$node" "$started" "$1" "${2:-}" >"$root/remote-operation.json.new" &&
    mv -f -- "$root/remote-operation.json.new" "$root/remote-operation.json"
}
# prior-operation: begin
# The revision of the operation before this one, read before this one's
# record replaces it. Every operation records itself and then installs the
# configuration copy, so this names the revision that last wrote the copy.
# A copy changed after that operation's last record was not left by it, and
# then nothing is said about who wrote it. Workers run dash, whose test
# compares modification times.
prior=$(sed -n 's/^{.*"revision":"\([a-f0-9]\{40\}\)".*$/\1/p' "$root/remote-operation.json" 2>/dev/null | head -n 1) || prior=''
# shellcheck disable=SC3013
[ ! "$HOME/.config/homelab/fleet.json" -nt "$root/remote-operation.json" ] || prior=''
# prior-operation: end
operation lock
# The fleet configuration is installed under the lock, so two overlapping
# runs never write it at once. It holds no secret.
phase='configuration-install'
IFS= read -r configuration || configuration=''
# Held in this shell only (never exported, never an argument) until it is
# written to a root-only file for the Tailscale play.
IFS= read -r tailnet_key || tailnet_key=''
# t3-customizations-v1: the preferences line also accepts a settings and customizations pair.
client_preferences=''
worker_bucket=''
if [ "${8:-}" = client-preferences ]; then
  IFS= read -r client_preferences || die CONFIGURATION_INSTALL_FAILED
  [ -n "$client_preferences" ] || die CONFIGURATION_INSTALL_FAILED
fi
if [ "${8:-}" = worker-bucket ] || [ "${9:-}" = worker-bucket ]; then
  IFS= read -r worker_bucket || die CONFIGURATION_INSTALL_FAILED
  [ -n "$worker_bucket" ] || die CONFIGURATION_INSTALL_FAILED
fi
if [ -n "$worker_bucket" ]; then
  mkdir -p "$HOME/.config/homelab" || die CONFIGURATION_INSTALL_FAILED
  chmod 700 "$HOME/.config/homelab" || die CONFIGURATION_INSTALL_FAILED
  printf '%s' "$worker_bucket" | base64 -d >"$HOME/.config/homelab/worker-bucket.json.new" || die CONFIGURATION_INSTALL_FAILED
  chmod 600 "$HOME/.config/homelab/worker-bucket.json.new" || die CONFIGURATION_INSTALL_FAILED
  mv "$HOME/.config/homelab/worker-bucket.json.new" "$HOME/.config/homelab/worker-bucket.json" || die CONFIGURATION_INSTALL_FAILED
fi
worker_bucket=''
if [ -n "$configuration" ]; then
  config_dir="$HOME/.config/homelab"
  # A machine converged before the repository was renamed keeps its copy here.
  if [ -f "$HOME/.config/dev-fleet/fleet.json" ] && [ ! -f "$config_dir/fleet.json" ]; then
    mkdir -p "$config_dir" || die CONFIGURATION_INSTALL_FAILED
    mv "$HOME/.config/dev-fleet/fleet.json" "$config_dir/fleet.json"
    record=$(printf '%s.%s' "$HOME/.config/dev-fleet/fleet.json" sha256)
    [ ! -f "$record" ] || mv "$record" "$config_dir/fleet.json.$(printf '%s' sha256)"
  fi
  # configuration-install: begin
  mkdir -p "$config_dir" || die CONFIGURATION_INSTALL_FAILED
  printf '%s' "$configuration" | base64 -d >"$config_dir/fleet.json.new" || die CONFIGURATION_INSTALL_FAILED
  sent=$(sha256sum <"$config_dir/fleet.json.new" | cut -d' ' -f1)
  [ "${#sent}" = 64 ] || die CONFIGURATION_INSTALL_FAILED
  # configuration-copy-decision: begin
  # Beside the copy is its record: the SHA-256 of the copy as converge last
  # wrote it. A copy that no longer matches its record was edited on this
  # machine, and is refused instead of replaced unless it already is what is
  # being installed. A copy from before the record existed is replaced, as it
  # always was: nothing says whether it was edited.
  #
  # So is a copy last written by a revision that keeps no record (a rollback
  # across the release that added it): that revision rewrote the copy and left
  # the record of an earlier one behind, so the record says nothing about the
  # copy. The evidence is not the record but the revision of the operation
  # before this one, read from Git: the fleet-owned checkout of that commit
  # holds its bootstrap script, and a script that keeps the record names it.
  # Only a script that is there and does not name it counts; a missing
  # checkout or an unreadable one leaves the refusal standing.
  #
  # This is the one rule. The manager asks every worker the same question
  # before it changes anything, by running these lines and the ones that read
  # the operation before this one (src/worker-configuration-copy.ts), so they
  # only read: $root, $prior, $config_dir, and $sent, the SHA-256 of the copy
  # that is being installed.
  record_unkept() {
    [ -n "$prior" ] && [ ! -L "$root/revisions" ] && [ ! -L "$root/revisions/$prior" ] || return 1
    git --git-dir="$root/revisions/$prior/.git" cat-file -e "$prior:bootstrap/fleet-remote-bootstrap.sh" 2>/dev/null || return 1
    named=0
    git --git-dir="$root/revisions/$prior/.git" grep -q -F 'fleet.json.sha256' "$prior" -- bootstrap/fleet-remote-bootstrap.sh >/dev/null 2>&1 || named=$?
    [ "$named" = 1 ]
  }
  copy_edited() {
    [ -f "$config_dir/fleet.json" ] && [ -f "$config_dir/fleet.json.sha256" ] || return 1
    held=$(sha256sum <"$config_dir/fleet.json" | cut -d' ' -f1) || held=''
    [ "$held" != "$sent" ] && [ "$held" != "$(cat "$config_dir/fleet.json.sha256")" ] && ! record_unkept
  }
  # configuration-copy-decision: end
  if copy_edited; then
    rm -f -- "$config_dir/fleet.json.new"
    die FLEET_CONFIGURATION_COPY_CHANGED
  fi
  mv "$config_dir/fleet.json.new" "$config_dir/fleet.json" || die CONFIGURATION_INSTALL_FAILED
  printf '%s\n' "$sent" >"$config_dir/fleet.json.sha256.new" || die CONFIGURATION_INSTALL_FAILED
  mv "$config_dir/fleet.json.sha256.new" "$config_dir/fleet.json.sha256" || die CONFIGURATION_INSTALL_FAILED
  # configuration-install: end
fi
phase=first-boot
# first-boot: begin
# A new machine answers SSH before its own first boot has finished: cloud-init
# may still be growing the disk and installing packages. Wait for it, within a
# bound, before any package work. A machine without cloud-init has nothing to
# wait for. Exit 2 is a first boot that finished with recoverable errors.
if command -v cloud-init >/dev/null 2>&1; then
  operation first-boot
  first_boot=0
  timeout "$first_boot_wait" cloud-init status --wait >/dev/null 2>&1 || first_boot=$?
  case "$first_boot" in
    0|2) ;;
    124) die FIRST_BOOT_PENDING;;
    *) die FIRST_BOOT_FAILED;;
  esac
fi
# first-boot: end
phase=resources
operation resources
# A bootstrap floor protects source transfer and minimal prerequisites. The
# Workstation baseline subsequently enforces its stricter declared capacity.
free_kib=$(df -Pk "$root" | awk 'END {print $4}')
free_inodes=$(df -Pi "$root" | awk 'END {print $4}')
case "$free_kib:$free_inodes" in *[!0-9:]*|:*|*:) die BOOTSTRAP_CAPACITY_UNVERIFIED;; esac
[ "$free_kib" -ge 2097152 ] && [ "$free_inodes" -ge 50000 ] || die BOOTSTRAP_DISK_CAPACITY_REQUIRED
phase=source-transfer
if [ "$source_mode" = transfer ]; then
bundle=$(mktemp "$root/source.XXXXXX")
# Leave no executable payload copies; this temporary file is only Git data.
base64 -d >"$bundle"
printf '%s  %s\n' "$bundle_sha" "$bundle" | sha256sum -c - >/dev/null 2>&1 || die SOURCE_DIGEST_MISMATCH
fi
phase=prerequisites
# prerequisites: begin
missing_prerequisites() {
  missing=''
  for package in git curl ca-certificates unzip xz-utils build-essential python3 ansible-core; do
    dpkg-query -W -f='${db:Status-Status}' "$package" 2>/dev/null | grep -qx installed || missing="$missing $package"
  done
}
missing_prerequisites
if [ -n "$missing" ]; then
  sudo -n true >/dev/null 2>&1 || die SUDO_AUTHORIZATION_REQUIRED
  # APT's own messages, in a private file read only for fixed patterns and
  # removed on exit: they tell a held lock, DNS, an unreachable archive and a
  # full disk apart. Nothing of them is reported.
  apt_log=$(mktemp "$root/apt.XXXXXX")
  # A package run that was cut off (the shell killed, the machine powered
  # off) leaves dpkg half-configured, whoever started it: this script, the
  # Ubuntu baseline upgrading one of these very packages, or the release's
  # own updates. Finishing it is the standard safe repair, the one the
  # baseline makes (ansible/ubuntu/tasks/dpkg.yml): tried once, bounded,
  # waiting while another package process holds the lock (never killing it).
  # Only a database still inconsistent afterwards stops the run.
  # dpkg reads its database lock even to audit, which needs root.
  if [ -n "$(sudo -n dpkg --audit 2>/dev/null)" ]; then
    lock_waits=0
    # shellcheck disable=SC2024
    until sudo -n timeout 600 env DEBIAN_FRONTEND=noninteractive LC_ALL=C dpkg --configure -a >"$apt_log" 2>&1; do
      grep -q 'locked by another process' "$apt_log" 2>/dev/null && [ "$lock_waits" -lt 24 ] || break
      lock_waits=$((lock_waits + 1))
      sleep 5
    done
    if [ -n "$(sudo -n dpkg --audit 2>/dev/null)" ]; then
      ! grep -q 'locked by another process' "$apt_log" 2>/dev/null || die APT_LOCK_CONTENDED
      ! grep -q 'No space left on device' "$apt_log" 2>/dev/null || die APT_DISK_FULL
      die DPKG_INTERRUPTED
    fi
    # The repair finishes the prerequisite a cut-off run was upgrading.
    missing_prerequisites
  fi
  # Earlier revisions marked their own installation here; the repair above
  # no longer asks who started a run, so the marker is only removed.
  rm -f -- "$root/prerequisites-pending"
  if [ -n "$missing" ]; then
    # The log belongs to the developer account; sudo only runs the command.
    # Never remove APT locks or kill package processes. Timeout keeps genuine
    # transactions bounded; Ubuntu archive signatures/TLS remain enabled.
    # shellcheck disable=SC2024
    sudo -n timeout 300 env LC_ALL=C apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o DPkg::Lock::Timeout=120 -o APT::Update::Error-Mode=any update >"$apt_log" 2>&1 || apt_failure APT_UPDATE_FAILED "$?"
    # shellcheck disable=SC2086,SC2024
    sudo -n timeout 600 env DEBIAN_FRONTEND=noninteractive LC_ALL=C apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o DPkg::Lock::Timeout=120 --no-install-recommends install -y $missing >"$apt_log" 2>&1 || apt_failure APT_INSTALL_FAILED "$?"
  fi
  rm -f -- "$apt_log"
  apt_log=''
fi
# prerequisites: end
phase=source-verification
deployment="$root/revisions/$revision"
[ ! -L "$root/revisions" ] && [ ! -L "$deployment" ] || exit 1
mkdir -p "$deployment"
if [ ! -e "$deployment/.git" ]; then
  [ -z "$(ls -A "$deployment")" ] || exit 1
  git -C "$deployment" init -q >/dev/null 2>&1 || exit 1
fi
# An interrupted initial fetch or checkout leaves a repository without a
# commit, possibly with some of the revision's files written. Resume only
# that state: every file present must be a file of the revision, so the
# checkout may write over it. An existing commit or other work is never reset.
if ! git -C "$deployment" rev-parse --verify HEAD >/dev/null 2>&1; then
  [ "$source_mode" = transfer ] || die SOURCE_CACHE_CHANGED
  [ "$(git -C "$deployment" rev-parse --show-toplevel)" = "$deployment" ] || exit 1
  # The bundle holds this commit without its history: declare the checkout
  # shallow at it so Git accepts a commit whose parents are absent.
  printf '%s\n' "$revision" >"$deployment/.git/shallow"
  git -C "$deployment" fetch --no-tags "$bundle" "$revision" >/dev/null 2>&1 || exit 1
  present=$(mktemp "$root/present.XXXXXX")
  expected=$(mktemp "$root/expected.XXXXXX")
  git -C "$deployment" -c core.quotePath=false ls-files --others | LC_ALL=C sort >"$present" || { rm -f -- "$present" "$expected"; die SOURCE_STATUS_FAILED; }
  git -C "$deployment" -c core.quotePath=false ls-tree -r --name-only "$revision" | LC_ALL=C sort >"$expected" || { rm -f -- "$present" "$expected"; die SOURCE_STATUS_FAILED; }
  foreign=$(LC_ALL=C comm -23 "$present" "$expected")
  rm -f -- "$present" "$expected"
  [ -z "$foreign" ] || die SOURCE_CHECKOUT_CONFLICT
  git -C "$deployment" checkout --force --detach "$revision" >/dev/null 2>&1 || exit 1
fi
[ -z "$bundle" ] || rm -f "$bundle"
bundle=''
[ "$(git -C "$deployment" rev-parse HEAD)" = "$revision" ] || exit 1
[ "$(git -C "$deployment" rev-parse --show-toplevel)" = "$deployment" ] || exit 1
clean=$(git -C "$deployment" status --porcelain) || die SOURCE_STATUS_FAILED
[ -z "$clean" ] || die SOURCE_CHECKOUT_CONFLICT
phase=toolchain
operation toolchain
cd "$deployment"
export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:/usr/local/bin:/usr/bin:/bin"
status_file="$root/toolchain-status.json"
ready_file="$root/toolchain-ready"
[ ! -L "$status_file" ] && [ ! -L "$ready_file" ] || die FLEET_STATE_PATH_UNSAFE
# Warm: the same toolchain inputs (tool pins, locks and the setup code itself)
# passed within a day, so a revision that changes none of them skips the full
# setup. Changed inputs, a failure or an older stamp run it.
toolchain_key=$(git rev-parse HEAD:mise.toml HEAD:mise.lock HEAD:.mise HEAD:bun.lock HEAD:package.json HEAD:bootstrap 2>/dev/null | tr '\n' ' ')
[ -n "$toolchain_key" ] || toolchain_key=$revision
# The tool profiles of the fleet configuration choose what is installed, so a
# changed configuration runs the setup again.
if [ -f "$HOME/.config/homelab/fleet.json" ]; then
  toolchain_key="$toolchain_key$(cksum <"$HOME/.config/homelab/fleet.json" | cut -d' ' -f1)"
fi
# A requested mise downgrade is the bootstrap's to do, so it runs.
if [ -z "$mise_downgrade" ] && [ "$(cat "$ready_file" 2>/dev/null)" = "$toolchain_key" ] && [ -n "$(find "$ready_file" -mmin -1440 2>/dev/null)" ]; then
  toolchain_warm=1
else
  toolchain_warm=''
  rm -f -- "$status_file" "$ready_file"
fi
bounded='timeout 1800'
# shellcheck disable=SC2086
if [ -z "$toolchain_warm" ] && ! $bounded bash bootstrap/bootstrap.sh --worker --node "$node" --non-interactive --status-file "$status_file" ${mise_downgrade:+"--$mise_downgrade"} >/dev/null 2>&1; then
  tool_phase=$(sed -n 's/.*"phase":"\([a-z0-9-]*\)".*/\1/p' "$status_file" 2>/dev/null) || tool_phase=''
  case "$tool_phase" in
    managed-config) die TOOLCHAIN_CONFIG_CONFLICT;;
    mise) die TOOLCHAIN_MISE_FAILED;;
    aws) die TOOLCHAIN_AWS_FAILED;;
    t3) die TOOLCHAIN_T3_FAILED;;
    global-config|shell) die TOOLCHAIN_PATH_CONFIGURATION_FAILED;;
    dependencies) die TOOLCHAIN_FROZEN_DEPENDENCIES_FAILED;;
    *) die TOOLCHAIN_CONVERGENCE_FAILED;;
  esac
fi
if [ -z "$toolchain_warm" ] && [ -d node_modules ]; then
  : >node_modules/.homelab-deps-ready
fi
# A new revision's checkout still needs its own (cached, frozen) dependencies.
if [ -n "$toolchain_warm" ] && [ ! -f node_modules/.homelab-deps-ready ]; then
  # shellcheck disable=SC2086
  $bounded mise exec --locked bun -- bun install --frozen-lockfile >/dev/null 2>&1 || die TOOLCHAIN_FROZEN_DEPENDENCIES_FAILED
  : >node_modules/.homelab-deps-ready
fi
[ -n "$toolchain_warm" ] || printf '%s' "$toolchain_key" >"$ready_file"
# Every synced revision is a full checkout with its own dependencies (about
# 1 GB). Keep two, the current and the previous: this one and the one T3's
# providers launch from, or the most recently used other when they are the
# same. The disk GC keeps the same two (resourceSafety.diskGcCheckoutsKept).
phase=cleanup
touch "$deployment"
applied=$(basename "$(readlink "$root/current" 2>/dev/null || true)")
kept=0
if [ -n "$applied" ] && [ "$applied" != "$revision" ] && [ -d "$root/revisions/$applied" ]; then kept=1; fi
# shellcheck disable=SC2012
for old in $(ls -1t "$root/revisions"); do
  case "$old" in *[!a-f0-9]*) continue;; esac
  [ "${#old}" = 40 ] || continue
  [ "$old" != "$revision" ] && [ "$old" != "$applied" ] || continue
  kept=$((kept + 1))
  [ "$kept" -gt 1 ] || continue
  rm -rf -- "${root:?}/revisions/$old" || true
done
phase=tailnet-key
# The key the manager minted for a worker that is not on the tailnet yet: a
# root-only file tailscale.yml joins with and deletes. sudo reads it from
# stdin, so it never appears in a process's arguments.
if [ -n "$tailnet_key" ]; then
  case "$tailnet_key" in *[!A-Za-z0-9_-]*) die TAILNET_KEY_INVALID;; esac
  printf '%s\n' "$tailnet_key" | sudo -n sh -c 'umask 077 && mkdir -p /run/homelab && cat >/run/homelab/tailnet-auth-key' || die TAILNET_KEY_DELIVERY_FAILED
fi
tailnet_key=''
phase=configuration
operation configuration
trap - EXIT INT TERM
# Node convergence writes its evidence to the result file, not to the SSH
# session: the session may be gone by the time it ends. The evidence is then
# printed for the manager that is still connected, under the same lock.
code=0
printf '%s' "$client_preferences" | timeout 5400 mise exec --locked bun -- bun src/node-converge.ts "$node" "$revision" "$t3_restart" >"$result.partial" 2>"$root/remote-operation.log" || code=$?
mv -f -- "$result.partial" "$result"
operation finished ",\"finished\":$(date +%s),\"exit\":$code"
cat -- "$result" || true
exit "$code"
