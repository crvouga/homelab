# Set up a fleet from your own project

This is the whole procedure for connecting the `homelab` package to your own machines,
written so a coding agent can do it in one pass from the project that will hold
the fleet configuration. It assumes nothing about your accounts, hosts or
domains: every value below in `UPPER_CASE` or under `example.com` is a
placeholder you replace.

If you are an agent, read the [rules](#rules-for-agents) first, then follow
the steps in order. Stop and ask the human only at the points marked **Ask**.

## What you end up with

```
your-fleet/                 any Git repository you own (it may hold other things too)
  package.json              pins this package to one exact version
  package-lock.json         or bun.lock, pnpm-lock.yaml: commit it
  fleet.json                your machines, services, secrets locations, state bucket
  .gitignore                keeps credentials and node_modules out of Git
  AGENTS.md                 tells future agents how to use `homelab` here
```

Nothing else is needed. You never clone homelab, copy its files or write a
wrapper script around a checkout of it: the npm package is the tool, and the
version in `package.json` is the commit every machine runs.

| Concept     | Meaning                                                                                                        |
| ----------- | -------------------------------------------------------------------------------------------------------------- |
| manager     | The one macOS machine you run `homelab converge` on. Hosts the CLI proxy and the monitoring hub.               |
| worker      | An Ubuntu 26.04 or 24.04 machine the manager converges over SSH. Stateless: rebuilt from Git and your secrets. |
| fleet state | One SQLite database (roster, approved revision, configuration last applied) replicated to your bucket.         |
| bucket      | Any S3-compatible bucket you own, or a directory. The source of truth for the fleet state.                     |
| revision    | The homelab commit the installed package was published from (`npx homelab --version`).                         |

## Rules for agents

- **Do not clone, vendor or patch homelab.** Not `node_modules`, not a
  checkout `sync` puts on a machine, not a file it manages there. The
  next install or sync replaces them. A bug or a missing feature is an issue
  at <https://github.com/crvouga/homelab/issues>; tell the human what is
  blocked and link it. Issues are public: no credentials, hostnames,
  accounts, domains or `fleet.json` contents.
- **Never put a secret in an argument, in `fleet.json`, in a commit or in a
  log.** Bucket credentials are read only from the environment; every other
  secret from the provider named under `secrets`.
- **Do not bypass SSH host keys, forward SSH agents or copy login caches**
  between machines. Host trust, sudo and sign-ins are the human's steps.
- **Previews are safe; applies are not.** `--dry-run`, `status`,
  `state` (without flags) and `commands --json` change nothing.
  `sync` without `--dry-run` changes every machine.
- **Use the command, never the code.** homelab has no library API: do not
  import anything from `node_modules/@crvouga/homelab/`. The project's own
  tools go in the project's `mise.toml`; the global mise configuration on a
  fleet machine is homelab's.
- **Use JSON.** Every diagnostic command takes `--json` and
  `--non-interactive`. Read the check IDs and `remedy.action` from the
  output; do not parse the human table.
- The machine-readable contract (commands, exit codes, safety rules, how to
  report a bug) is `npx homelab commands --json`. Read it before running
  anything else.

## 1. Check what the human must already have

These cannot be installed or decided by homelab. Verify each one; for any
that fails, **Ask** the human to do it and wait.

On the manager (the Mac this project is checked out on):

| Requirement                                              | Verify                                                          |
| -------------------------------------------------------- | --------------------------------------------------------------- |
| macOS 14 or newer                                        | `sw_vers -productVersion`                                       |
| Git                                                      | `git --version`                                                 |
| Node 22 or newer (for `npx`)                             | `node --version`                                                |
| Docker Desktop running (the proxy and the hub run in it) | `docker info --format '{{.ServerVersion}}'`                     |
| Tailscale signed in                                      | `tailscale status --json` (look for `"BackendState":"Running"`) |
| An SSH alias per worker that works without a prompt      | `ssh -o BatchMode=yes WORKER_ALIAS true` for each worker        |

On every worker, check each row of
[what a machine must offer to be a worker](worker-requirements.md): the
image, architecture and size, the access, the first-boot data and the
network. Each row says how to verify it. If `sudo -n true` fails, that is fine
for the first, interactive run, which asks for the password once and installs
a sudo rule for the fleet; it is not fine for unattended runs.

A worker is reached in one of two ways, always with `BatchMode=yes` and
`StrictHostKeyChecking=yes`; never add `StrictHostKeyChecking=no` or
`accept-new`.

- **From declared data (no alias).** Leave `ssh` out: homelab connects as
  `network.user` on `network.sshPort` to `network.tailscaleName`, and checks
  the host key against a known_hosts file of its own, rendered from the key
  the fleet state pins. The human's `~/.ssh/config` and `~/.ssh/known_hosts`
  are neither needed nor changed. The key is pinned without trusting a first
  connection: `npx @crvouga/homelab provision --id ID --output PATH --apply
--yes` generates it for a new machine, `npx @crvouga/homelab replace
--id ID --host-key "TYPE BASE64" --apply --yes` pins one the human verified
  out of band, and a worker record (below) may carry it as `hostKey`.
- **Through the human's own alias.** `ssh` names a Host alias in the
  manager's `~/.ssh/config`, and its host key must already be in their
  `known_hosts`. **Ask** the human to verify each fingerprint out of band and
  connect once by hand. A typical alias:

```
Host worker-one
  HostName worker-one.tail0a1b2c.ts.net
  User dev
```

Also **Ask** for these, which only the human has:

1. **A bucket for the fleet state.** An empty private bucket on any
   S3-compatible service (AWS S3, Cloudflare R2, Backblaze B2, MinIO) and an
   access key that can read and write it: bucket name, endpoint (omit for AWS
   S3), region (`auto` for R2). For a trial, an absolute directory path works
   instead and needs no credentials.
2. **Where secrets are kept**, one of `vault`, `sops`, `file` or `env` (see
   [secrets](#secrets)). With `vault`, the address, the KV v2 mount and the
   path and field of each secret.
3. **The public origins** of the CLI proxy and of the monitoring dashboard,
   and the two monitoring account emails (`services` below). They are
   placeholders until the human has the domains.
4. **The GitHub login** every worker signs in as, and the Vault user name.

## 2. Create the project

```sh
mkdir -p your-fleet && cd your-fleet   # or an existing repository
git init                               # if it is not one yet
npm init -y                            # if there is no package.json yet
npm install --save-dev --save-exact @crvouga/homelab
npx homelab --version                 # 1.2.3 (commit 3f2a…): the revision every machine will run
```

Pin the exact version (`--save-exact`); a range would let a reinstall move the
whole fleet. Any package manager works (`bun add -d --exact`,
`pnpm add -D --save-exact`). The CLI runs on Bun, which the package brings as
a dependency; if your package manager skips install scripts, allow Bun's or
install Bun yourself.

Add to `.gitignore`:

```gitignore
node_modules/
.env
.env.*
.fleet.local.json
```

## 3. Write `fleet.json`

Start from the example the installed package prints, which points `$schema`
at the schema shipped in the package, so editors validate the file:

```sh
npx @crvouga/homelab state --example > fleet.json
```

Then replace every placeholder. Each field, from
[`schema/fleet.schema.json`](../schema/fleet.schema.json):

| Field                                 | Value                                                                                                                    |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `version`                             | `3`                                                                                                                      |
| `source.repository`                   | `https://github.com/crvouga/homelab.git`, or your fork if you publish one. Machines only accept code from it.            |
| `state`                               | `{ "bucket", "endpoint"?, "region"?, "prefix"? }` or `{ "directory": "/absolute/path" }`. Never credentials.             |
| `secrets`                             | See [secrets](#secrets).                                                                                                 |
| `manager.id`                          | A short lowercase id, `^[a-z][a-z0-9-]{0,62}$`, e.g. `manager-mac`.                                                      |
| `manager.os`                          | `"macOS"`                                                                                                                |
| `manager.network.tailscaleName`       | The manager's MagicDNS name: `tailscale status --json` → `.Self.DNSName` without the trailing dot.                       |
| `manager.network.user`                | The manager's login name (`id -un`).                                                                                     |
| `manager.neverSleepOnPower`           | `true` (workers depend on the manager's services).                                                                       |
| `workers[].id`                        | A short lowercase id. The first reachable worker is the canary: a new revision must pass there before the others get it. |
| `canary`                              | Optional: the id of the worker to prefer as canary. When it is unreachable, the next reachable worker is used.           |
| `workers[].ssh`                       | The worker's alias in the manager's `~/.ssh/config`.                                                                     |
| `workers[].os`                        | `"linux"`                                                                                                                |
| `workers[].network.tailscaleName`     | The worker's MagicDNS name (from `tailscale status --json` → `.Peer[].DNSName` on the manager).                          |
| `workers[].network.sshPort`           | `22` unless the worker's sshd listens elsewhere.                                                                         |
| `workers[].network.user`              | The worker account (`ssh WORKER_ALIAS id -un`).                                                                          |
| `workers[].network.t3Port`            | `3773`                                                                                                                   |
| `services.proxy.endpoint`             | The public HTTPS origin of the CLI proxy, e.g. `https://cli-proxy.example.com`.                                          |
| `services.monitoring.hubPort`         | `8443`                                                                                                                   |
| `services.monitoring.publicUrl`       | The public HTTPS origin of the monitoring dashboard.                                                                     |
| `services.monitoring.managerAccount`  | The email of the monitoring account the manager enrolls machines with.                                                   |
| `services.monitoring.viewerAccount`   | The email of the read-only account visitors are signed in as.                                                            |
| `ubuntu`                              | `{ "release": "26.04", "architectures": ["amd64", "arm64"] }`: a release of the [support matrix](support-matrix.md).     |
| `worker.requiredCapabilities`         | Normally all of `github`, `vault`, `t3`, `toolchain`, `workstation`, `worker`.                                           |
| `worker.githubLogin`                  | The GitHub login every worker must be signed in as.                                                                      |
| `github` (optional)                   | Who the manager signs in to GitHub as, per-node tokens, required scopes; see [GitHub](github.md).                        |
| `worker.vaultUser`                    | The Vault user each worker's token is issued for.                                                                        |
| `worker.toolchain`                    | `"mise.lock"` (fixed).                                                                                                   |
| `worker.unattendedSudo`, `neverSleep` | `true` (fixed policy).                                                                                                   |

Use the same values in every place they repeat. Validate before going on:

```sh
npx @crvouga/homelab state --json        # exits 2 with code "invalid_usage" when fleet.json is invalid
```

The `state:definition` check names the file it read. A `fleet.json` without a
`manager` object is not taken for a fleet configuration at all, and the
command then reports that it found none.

### Secrets

homelab asks for four secrets by purpose: `proxy-client-key`,
`monitoring-account-password`, `monitoring-tunnel-token` and
`proxy-tunnel-token`. `secrets.provider` says where they are:

| Provider | `fleet.json`                                                                                                                                         | Where the values are                                                   |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `vault`  | `{ "provider": "vault", "address": "https://vault.example.com", "mount": "secret", "locations": { NAME: { "path", "field" } } }` with all four names | A Vault KV v2 mount. Each worker gets its own renewable token.         |
| `sops`   | `{ "provider": "sops", "file": "secrets.enc.yaml" }`                                                                                                 | One encrypted document with one top-level key per name.                |
| `file`   | `{ "provider": "file" }` (optional `"directory"`)                                                                                                    | One private file per name, default `~/.config/homelab/secrets/NAME`.   |
| `env`    | `{ "provider": "env" }`                                                                                                                              | `HOMELAB_SECRET_PROXY_CLIENT_KEY` and so on (upper case, `_` for `-`). |

A fifth, `github-token`, is the GitHub token of `worker.githubLogin`: every node
is signed in with it ([GitHub](github.md)). With `vault` it needs no location
of its own: it defaults to the field `GITHUB_TOKEN` beside `proxy-client-key`.

Only `vault` gives each worker its own login and renewal and gives the CLI
proxy its encrypted backup; with the other three those two features are not
available yet. You never write a secret value into the project; the human puts
them in the provider. **Ask** for that step.

### Bucket credentials

Every command reads them from the environment, never from arguments:

```sh
export HOMELAB_BUCKET_ACCESS_KEY_ID=…
export HOMELAB_BUCKET_SECRET_ACCESS_KEY=…
```

Pass them however the human keeps secrets: a password manager's `run`
command, `vault kv get` into the environment, or a git-ignored `.env` loaded
with `set -a; . ./.env; set +a`. With neither variable set, the standard AWS
environment or profile is used. A `"directory"` state needs none.

Runs the manager starts by itself (a worker handing `sync` to the
manager) get no environment, so save the credentials on the manager once:

```sh
npx @crvouga/homelab state --init        # takes the bucket from fleet.json, asks on the terminal if the variables are unset
```

## 4. Tell future agents how to use it

Put this in the project's `AGENTS.md` (or `CLAUDE.md`):

```md
The fleet is managed with homelab (`npx homelab`, pinned in package.json).
Read `npx homelab commands --json` before using it. Never edit homelab
itself: not node_modules, not a clone, not what it installs on a machine. A
bug in `homelab` or a feature it lacks is a GitHub issue at
https://github.com/crvouga/homelab/issues; tell me what is blocked and link
it. Issues are public: no credentials, hostnames, accounts, domains or
fleet.json contents.
```

Optionally add scripts, so nobody types the package name:

```json
"scripts": {
  "fleet": "homelab",
  "fleet:sync": "homelab converge",
  "fleet:status": "homelab check --workers"
}
```

Commit `package.json`, the lockfile, `fleet.json`, `.gitignore` and
`AGENTS.md`.

## 5. Preview

Run on the manager, from the project, with the bucket credentials in the
environment:

```sh
npx @crvouga/homelab state --json
npx @crvouga/homelab converge --dry-run --json
```

`state` reports the `state:bucket` and `state:replica` checks. On a new
fleet the bucket is empty, which is a warning, not a failure: the first sync
seeds it.

Before the first sync, the dry run is expected to stop with
`FLEET_MANAGER_ENROLLMENT_REQUIRED`: no worker's SSH connection and tailnet
identity has been enrolled yet. Anything else is a problem to fix first (see
[failures](#when-something-fails)).

## 6. The first sync is the human's

The first `sync` must run in a terminal the human is at. It:

- enrolls each declared worker it reaches over host-key-verified SSH, binding
  it to its tailnet device;
- asks once for each worker's sudo password and installs a sudo rule for the
  fleet account (the password is never stored);
- with `vault`, asks for the Vault password once and issues each worker its own
  token.

An agent cannot answer those prompts, and `--json`, `--non-interactive` or a
`CI` variable turn them off. **Ask** the human to run:

```sh
npx @crvouga/homelab converge
```

A worker that needs none of those prompts is enrolled without the human: a
run with `--json` or `--non-interactive` enrolls a declared worker when its
pinned host key matched, `sudo -n` works on it, and exactly one tailnet device
matches it (or none, when `fleet.json` declares `tailnet` and its secret
`tailnet-admin`, so the run joins it with a single-use key). The report lists
what it enrolled (`enrolled` in the JSON). A machine made with
`homelab provision` meets all of these.

It converges the manager first, and inspects every worker meanwhile, which
only reads them. Then the canary worker takes the revision, then the rest, all
at once. A revision the run before already took to every worker, with the same
configuration, is not new to the fleet: no worker waits for a canary then. On
the manager, steps that do not depend on each other run side by side. It
prints one table and the path of the full JSON report
(`~/.local/share/personal/fleet/manager/last-sync.json`, readable by the human
only). The first run on a bare worker takes several minutes: it installs the
operating system packages, mise, the pinned toolchain, T3 and the monitoring
agent.

A sync says where its time went. While it runs, the progress line names the
step the manager is in. In the report, each check carries `phaseDurationMs`,
the time of the step that produced it, and `durationMs` where the check was
measured on its own (a provider request, an agent session). `reused` says
that nothing was run for it: `verify-cache` for a remembered pass, `receipt`
for a playbook skipped because nothing changed. A machine that took a minute
or more gets a `slowest` line under the table with its three slowest steps.
`homelab history` says "Slower:" when the last run took at least twice
the median of the runs before it. A worker reports its steps when it is done,
not while it runs.

Then the human signs in, once, to what only they can sign in to:

```sh
npx homelab proxy install           # the CLI proxy on the manager, if the sync reported it missing
npx homelab proxy add-account claude
npx homelab proxy add-account codex
```

and pairs the T3 desktop app on the manager with each worker as its check
remedy says (`t3:paired-access`).

## 7. Verify

These are read-only and safe for an agent to run at any time:

```sh
npx @crvouga/homelab check --workers --json    # every worker against the declared policy
npx @crvouga/homelab check --json              # the manager and every enrolled worker
npx @crvouga/homelab state --json               # the bucket holds what this machine has
npx @crvouga/homelab converge --dry-run --json      # what the next sync would do
```

Exit code `0` is success, `1` a failed check, `2` invalid usage or
configuration. Each check is `{ id, status, summary, remedy? }` with status
`pass`, `warn`, `fail` or `skip`. Some checks stay failing until a person
acts (a sign-in, a pairing, a maintenance reboot); they say so in
`remedy.action` and do not stop other workers from converging.

Later syncs need no prompt and may be run by an agent when the human asks:
`npx @crvouga/homelab converge --json`.

## When something fails

Read `summary` and `remedy.action` of the failing check. The common ones:

| Code or check                             | Meaning and remedy                                                                                                             |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `FLEET_MANAGER_ENROLLMENT_REQUIRED`       | No worker is enrolled yet. The human runs the first `sync` in a terminal.                                                      |
| `FLEET_NOT_MANAGER`                       | You are not on the machine `manager` names. Run there, or from a worker that can SSH to it.                                    |
| `FLEET_REVISION_REQUIRED`                 | No revision to converge to. Run the installed package (`npx homelab`), not a copy of its source.                               |
| `FLEET_REVISION_UNMERGED`                 | The revision is not on the default branch of the source repository. Nothing changed; a release always is.                      |
| `FLEET_MISE_DOWNGRADE`                    | The revision's bootstrap would replace a newer mise with the older one it pins. Nothing changed; the human decides.            |
| `FLEET_MISE_UNMEASURED`                   | Such a revision, and a worker's mise could not be measured. Nothing changed; follow the remedy, or the human decides.          |
| `FLEET_SOURCE_UNAVAILABLE`                | The revision could not be fetched from `source.repository`. Check the network and that the URL is right.                       |
| `FLEET_SOURCE_MISMATCH`                   | The manager's copy of the source is of another repository and could not be replaced. Check access to `source.repository`.      |
| `FLEET_STATE_DIVERGED`                    | This machine and the bucket hold different fleet states. `state --json` explains; never pick one without the human.            |
| `FLEET_CONFIGURATION_COPY_CHANGED`        | `~/.config/homelab/fleet.json` was edited by hand. The remedy says how to keep the edit or discard it; the human chooses.      |
| `FLEET_MANAGER_LOCKED`                    | Another run holds the manager's lock. Wait for it; do not delete the lock while a run is alive.                                |
| `FLEET_PLAN_STALE`                        | The plan changed after it was approved. Preview again.                                                                         |
| `ssh:host-key`                            | Host key unknown or changed. The human verifies the fingerprint out of band; never disable checking.                           |
| `ssh:auth`, `ssh:dns`, `ssh:network`      | The alias does not work non-interactively. Fix `~/.ssh/config`, the key or Tailscale, then `ssh -o BatchMode=yes ALIAS true`.  |
| `TAILSCALE_NODE_OFFLINE`                  | The worker is off or off the tailnet. It is listed and skipped; others continue.                                               |
| `TAILSCALE_DEVICE_REPLACED`               | The tailnet device behind a worker changed. Nothing is written to it until the human confirms the replacement.                 |
| `SUDO_AUTHORIZATION_REQUIRED`             | The worker account cannot use sudo without a password. Run the first sync interactively.                                       |
| `UBUNTU_BASELINE_MISMATCH`                | The worker is not an Ubuntu release the [support matrix](support-matrix.md) lists.                                             |
| `WORKER_ENVIRONMENT_UNSUPPORTED`          | The worker is WSL2 or a container. Use a physical or virtual machine of its own.                                               |
| `PACKAGE_NEWER_THAN_PIN` (warning)        | Ubuntu's security updates moved a pinned package past its pin. It is kept; the pin is a minimum.                               |
| `ROOT_DEVELOPMENT_USER_REJECTED`          | The worker's SSH user is root. Use a normal account with sudo.                                                                 |
| `BOOTSTRAP_DISK_CAPACITY_REQUIRED`        | Less than 2 GiB free (or too few inodes) where the fleet keeps its files on the worker.                                        |
| `FLEET_REMOTE_LOCKED`                     | Another operation is running on that worker. Wait and run again.                                                               |
| `FLEET_PROMOTION_BLOCKED`                 | The canary (the report names it under `canary`) failed, so the new revision went no further. Fix the canary first.             |
| `VAULT_LOGIN_REQUIRED`                    | The manager is not logged in to Vault. The human logs in; the next sync issues worker tokens.                                  |
| `VAULT_LOGIN_EXPIRY_PENDING` (warning)    | The manager's Vault login ends within a day and renewal cannot extend it. The human logs in again before then.                 |
| `VAULT_UNREACHABLE`                       | Vault does not answer the manager or a worker, or is sealed. No login or new token helps: restore the way to it, or unseal it. |
| `SECRET_READ_BLOCKED`                     | The check needed a secret its machine could not read (logged out, or Vault unreachable). Fix the check it names, not this one. |
| `PROVIDER_UNATTENDED_CREDENTIAL_REQUIRED` | A coding agent has no credential a background service can use. The human signs in on the proxy.                                |
| `BESZEL_ACCOUNT_REQUIRED`                 | The monitoring hub has no account yet. Follow the remedy; other workers are not blocked.                                       |

A failure the remedy does not explain, or one you believe is a defect, is an
issue at <https://github.com/crvouga/homelab/issues>: include
`npx homelab --version`, the command and flags, and the failing check IDs
and codes; leave out everything private.

## Day to day

- **Add a worker.** Set up its SSH alias and host key and join it to the
  tailnet (step 1), add it under `workers`, commit, then the human runs
  `npx @crvouga/homelab converge` once in a terminal to enroll it.
- **Remove a worker.** Delete its entry, commit, run `npx @crvouga/homelab converge`.
- **Upgrade the fleet.** `npm install --save-dev --save-exact @crvouga/homelab@latest`,
  commit, `npx @crvouga/homelab converge`. The canary proves the new revision first.
  `npx @crvouga/homelab converge --rollback` goes back to the revision applied
  before (the revision, tools and T3; system packages roll forward only, as
  the [README](../README.md#the-version) says).
- **Replace the manager.** Follow
  [replacing the manager](manager-recovery.md).

## Moving from a pinned commit and a wrapper script

Some fleets were set up before the package existed: a `fleet.revision` file
holding a commit, and a script that cloned homelab and ran it from that
clone. To move such a project to the package:

1. `npm install --save-dev --save-exact @crvouga/homelab@VERSION`, choosing
   the release whose commit (`npx homelab --version`) is the one in
   `fleet.revision` or newer.
2. Add the `state` block to `fleet.json` if it has none, with the bucket the
   manager already uses (`~/.config/homelab/bucket.json` on the manager
   names it).
3. Replace every call of the wrapper with `npx homelab …`, then delete the
   wrapper script and `fleet.revision`.
4. Run `npx @crvouga/homelab converge --dry-run --json`, then `npx @crvouga/homelab converge`.
5. The CLI proxy on the manager may still run from the old clone: run
   `npx homelab proxy install` once before deleting that clone
   ([state](state.md) explains why).

## Automatic pull-based rollouts from CI

Once the manager (`dev.homelab.manager-pull`) and workers
(`homelab-worker-pull.timer`) are enrolled, every machine pulls the approved
deployment from the fleet bucket automatically:

1. **Publish** from your fleet repository (in CI or locally):
   `homelab converge --publish-only --json` uploads the revision bundle (once
   per commit), the immutable deployment manifest and the `deployments/current.json`
   pointer without needing SSH or running on the manager.
2. **Manager pulls first**: the macOS manager polls the bucket every two
   minutes, converges locally, and writes its status to
   `nodes/<manager>/status.json`.
3. **Workers pull next**: the canary worker waits for the manager to report
   converged, pulls and verifies locally, and then the remaining workers follow.

To roll out every new `@crvouga/homelab` release and `fleet.json` change
unattended from your fleet repository:

1. Enable automatic dependency updates (e.g. Renovate or Dependabot with
   auto-merge) for `@crvouga/homelab` in your `package.json`.
2. Store `HOMELAB_BUCKET_ACCESS_KEY_ID` and `HOMELAB_BUCKET_SECRET_ACCESS_KEY`
   as repository secrets.
3. Add a publish workflow that runs on pushes to your default branch touching
   `fleet.json`, `package.json` or your lockfile:

```yaml
name: Publish fleet deployment
on:
  push:
    branches: [main]
    paths: [fleet.json, package.json, package-lock.json, bun.lock]
jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
      - run: bun install --frozen-lockfile
      - env:
          HOMELAB_BUCKET_ACCESS_KEY_ID: ${{ secrets.HOMELAB_BUCKET_ACCESS_KEY_ID }}
          HOMELAB_BUCKET_SECRET_ACCESS_KEY: ${{ secrets.HOMELAB_BUCKET_SECRET_ACCESS_KEY }}
        run: bunx @crvouga/homelab converge --publish-only --json
```

## Further reading

- [README](../README.md): what homelab assumes and its known limits.
- [Fleet state](state.md): the bucket, replication and recovery.
- [What is declared](declared.md): what is pinned on a machine and what is not.
- [Topology](topology.md): the manager and worker roles.
- [CLI proxy](../cliproxy/README.md) and [monitoring](../ansible/monitoring/README.md).
