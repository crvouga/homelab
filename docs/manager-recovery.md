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
at login (Docker’s own setting and homelab’s LaunchAgent
`dev.homelab.docker-desktop`) are applied by `ansible/macos/manager.yml`. The per-user services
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

Converge installs and loads the LaunchAgent `dev.homelab.docker-desktop`,
which opens Docker Desktop (`com.docker.docker`) at every login. Before
publishing, the installed release follower reads that agent with
`launchctl print`. That needs no privacy grant, so a scheduled run passes
`docker-autostart` with no setup on the Mac, and none of the steps below
are needed. Check it from any session:

```sh
launchctl print "gui/$(id -u)/dev.homelab.docker-desktop" | grep com.docker.docker
```

The gate still fails closed. When that agent is not loaded, the job falls
back to the boolean `AutoStart` in Docker Desktop’s current settings. A
visible **Data shared by Docker and affiliated apps** grant for mise can
coexist with a denied scheduled read. Run converge from a signed-in session
to load the agent. Only if the agent cannot be loaded, the shortcut below
gives the fallback read a separate grant through Apple Shortcuts. This
procedure requires no Full Disk Access.

1. In Docker Desktop Settings → General, enable **Start Docker Desktop when
   you sign in to your computer**. Docker documents the manager user's
   settings file at `~/Library/Group Containers/group.com.docker/settings-store.json`.
2. In the manager user's Shortcuts app, create a shortcut named exactly
   **Read Docker Desktop Settings for homelab**. Add **Get File from Folder**.
   Use the folder picker (⌘⇧G) to select
   `~/Library/Group Containers/group.com.docker` and enter
   `settings-store.json` as the relative path. Keep **Error If Not Found**
   enabled. Add **Get Text from Input** as the final action, taking the file
   from the first action. This looks up the current file by name on every run,
   including after Docker replaces it. The shortcut needs only that folder
   and those two read actions. A saved copy or a literal answer would make
   the gate measure the wrong thing.
3. Run the shortcut once as the signed-in manager user to handle any access
   prompt. Allow access to the selected Docker folder for this shortcut.
   To check that the command completes without printing the settings, run

   ```sh
   /usr/bin/shortcuts run 'Read Docker Desktop Settings for homelab' --output-path - --output-type public.plain-text >/dev/null
   ```

   The scheduled job tries the shortcut when it cannot read the file directly.
   A file reported missing fails verification immediately.
   It parses the JSON in memory and reports only the outcome. A successful
   read of `false` fails as `docker-autostart`. A failed command, malformed
   JSON or a missing or non-boolean value fails as `docker-autostart-unverified`.

4. For acceptance, wait for the installed release follower’s next tick or
   start that same job now, with its installed environment and flags.

   ```sh
   launchctl kickstart "gui/$(id -u)/personal-fleet-sync"
   ```

   Check the **new scheduled report** for a passing `manager:boot-recovery`.
   For a pending release, confirm that the same run passes
   `deployment:publish` and the deployment pointer advances to the selected
   revision. If access is still denied, check the shortcut’s folder selection
   and privacy permissions in the signed-in user’s Shortcuts app. Leave the
   gate in place until the installed job can read the current setting.

[Docker Desktop settings and file location](https://docs.docker.com/desktop/settings-and-maintenance/settings/) ·
[Apple’s Shortcuts command-line guide](https://support.apple.com/guide/shortcuts-mac/run-shortcuts-from-the-command-line-apd455c82f02/mac) ·
[shortcuts(1) output path and type](https://keith.github.io/xcode-man-pages/shortcuts.1.html)
