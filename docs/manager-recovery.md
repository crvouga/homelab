# Replacing the manager

This is the one runbook for a manager that is replaced or lost: stolen, a dead
disk, or a new machine. Other documents link here and do not describe the
procedure themselves.

## What must exist off the machine

Nothing on the old manager is needed. Before you need this runbook, make sure
these exist elsewhere:

| What                                | Where                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------ |
| Your project: `fleet.json`, the pin | Its Git remote                                                           |
| The fleet state                     | The bucket `fleet.json` names under `state`                              |
| The bucket's two credentials        | Your password manager (never the manager alone)                          |
| Secrets                             | Your `secrets` provider; `file` and `env` secrets must be kept elsewhere |
| The CLI proxy's encrypted snapshots | Its restic repository (`vault` secrets provider only)                    |
| Your Tailscale and Docker accounts  | Yours: signing in is the only step only you can do                       |

## Restore

On the new machine, with Git, Node and Docker installed:

1. Give it the manager's local host name: `manager.id` in `fleet.json`
   (`sudo scutil --set LocalHostName ID` on macOS). `sync` refuses to
   run on any other machine.
2. Sign in to Tailscale and approve the device. Sign in to Docker Desktop if
   your plan needs it.
3. Fetch the project and check every prerequisite. Nothing is changed:

   ```sh
   git clone YOUR-PROJECT && cd YOUR-PROJECT && npm ci
   export HOMELAB_BUCKET_ACCESS_KEY_ID=… HOMELAB_BUCKET_SECRET_ACCESS_KEY=…
   npx @crvouga/homelab recover --dry-run
   ```

   It fails on anything missing (`restore:*` checks, each with its remedy)
   and lists what will be restored, in order.

4. Restore, then converge:

   ```sh
   npx @crvouga/homelab recover              # the fleet state, from the bucket
   npx @crvouga/homelab converge --take-over     # the manager, then every worker
   npx @crvouga/homelab state --init         # credentials for runs the manager starts itself
   npx homelab proxy install           # the proxy, from its snapshots
   ```

   The proxy's own steps are in [its migration runbook](../cliproxy/docs/migration.md).
   `--take-over` is needed while the old manager's lease runs (seven days
   after its last change). Use it only once the old machine is gone: an old
   manager that wakes up afterwards is refused with `FLEET_MANAGER_LEASE_HELD`.

Workers need nothing: they reach the manager by its Tailscale name, so they
follow it once the new machine holds that name. If the Tailscale name
changed, change `manager.network.tailscaleName` in `fleet.json` and run
`sync`, which re-points every worker.

## What is lost

The monitoring hub's metric history, alerts and settings made by hand. Its
accounts and systems are recreated. With `env` or `file` secrets, whatever
was only on the old manager.

## Coming back by itself

A manager restarts after a power cut only when it is set up to
(`manager:boot-recovery` in `status`): `autorestart` and Docker Desktop
at login are applied by `ansible/macos/manager.yml`. The per-user services
need a user session. **With FileVault on, a Mac waits at the login window
after every restart until a person signs in**, so nothing comes back
unattended. That is the trade-off: FileVault protects the proxy's logins and
the bucket credentials on a stolen Mac; automatic login without FileVault
lets the fleet recover from a power cut alone. `status` reports
FileVault as a warning with that consequence; the choice is yours.

To retire only a replaced legacy monitoring job, first run
`homelab converge --only legacy-monitoring --dry-run`. Apply the same command
without `--dry-run`. This runs only the migration playbook, without toolchain
upgrades, enrollment or service restarts. It requires a running replacement,
retires the exact legacy label and verifies that the replacement PID survived;
it preserves monitoring identity, configuration and history.

## Docker Desktop settings from a scheduled run

The LaunchAgent reads Docker Desktop’s current Start at Login setting before
publishing. If the scheduled report says `docker-autostart-unverified` while
interactive converge passes, check access from the installed job.

1. Sign in as the manager user. In Docker Desktop Settings → General, enable
   **Start Docker Desktop when you sign in to your computer**. Docker stores
   this setting in `~/Library/Group Containers/group.com.docker/settings-store.json`.
   A missing file or non-boolean setting also fails verification. Open Docker
   Desktop and save the setting in that case.
2. Start Apple's read-only privacy attribution log. Leave it running for
   the next scheduled tick. To start an actual scheduled converge immediately,
   run the second command in a separate Terminal window.

   ```sh
   log stream --debug --predicate 'subsystem == "com.apple.TCC" AND eventMessage BEGINSWITH "AttributionChain"'
   ```

   ```sh
   launchctl kickstart "gui/$(id -u)/personal-fleet-sync"
   ```

3. For a denied request at the time of that run, identify the responsible
   app or executable in the attribution chain. In **System Settings →
   Privacy & Security**, allow that identity access to the Docker settings
   folder if macOS offers a folder-specific grant. On managed Macs the
   administrator can configure Privacy Preferences Policy Control for the
   responsible signed identity. Older systems may offer only Full Disk
   Access. That permission applies to other programs the runtime executes
   and covers files outside Docker, so review its scope before granting it.
   An interactive Terminal grant applies to a different launch context.
   Keep the attribution log on the manager.
4. Start the installed job again or wait for its next tick. Confirm its
   scheduled report passes `manager:boot-recovery`. Recheck attribution
   if a runtime upgrade changes the identity macOS evaluates.

[Docker Desktop settings](https://docs.docker.com/desktop/settings-and-maintenance/settings/) ·
[Apple privacy attribution and managed permissions](https://support.apple.com/guide/deployment/privacy-preferences-policy-control-payload-dep38df53c2a/web) ·
[Apple folder-specific and Full Disk Access permissions](https://support.apple.com/en-us/149699)
