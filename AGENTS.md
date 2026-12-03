# Agent notes

- homelab keeps one macOS **manager** and Ubuntu **workers** in sync. Use
  exactly those words. Read `README.md` first.
- **Nobody clones this repository to run a fleet.** homelab is used as the
  published package, from a consumer's project that holds its `fleet.json`
  and pins the package version. The package names the commit it was published
  from (`src/package-info.ts`); machines run fleet-owned checkouts of that
  commit, fetched from the source repository. Nothing may depend on a clone,
  on the directory the CLI was started in, or on where a package manager put
  the package: no path into them is ever written to a machine. A checkout is
  for developing homelab only.
- **Agents in other projects ask; they never patch.** From a consumer's
  project a change to homelab is a GitHub issue in this repository, and the
  tool tells them so: the tracker is `bugs` in `package.json`, printed by
  `homelab --help` and carried with the rule in the agent contract
  (`support` in `src/cli/agent-guide.ts`). Keep that text true when the way a
  change is requested changes. Issues are public and come from other fleets:
  never copy a hostname, account or domain from one into a tracked file.
- **The package is a command, not a library.** It declares no `main` or
  `exports` and nothing under `src/` is a supported import
  (`features/rules/package.feature`). A consumer that needs a building block
  asks for a command. On a fleet machine the global mise configuration is
  homelab's; a project pins its tools in its own `mise.toml`.
- **No fleet's identity in this repository.** No account, email, hostname,
  domain, tailnet name or consumer repository in tracked files; they belong in
  the consumer's `fleet.json`, read only through `src/fleet-config.ts`
  (`cliproxy/scripts/fleet_config.py` for the proxy scripts).
  `features/rules/identity.feature` enforces this.
- **Declare, then measure.** Anything that changes a machine is an Ansible task
  (`ansible/`, builtin modules only) or a mise pin. TypeScript refuses
  conflicts beforehand and measures the result afterwards; it must not run
  `systemctl start|restart|enable`, `tailscale serve`, `apt` or similar itself.
  A version or digest is written once, in a lock or policy file
  (`mise.toml`, `mise.lock`, `ansible/*/policy.json`,
  `ansible/monitoring/lock.json`, `ansible/uv.lock`), never in a script or in
  TypeScript. `features/rules/declared.feature` enforces this and `docs/declared.md`
  lists what is not declared yet: add to neither list.
- **Text written to machines is an interface.** Managed-file contents, unit
  names, launchd labels, state paths and ownership markers already exist on
  running machines. Changing one is a migration, never a rename. An ownership
  check compares the marker text only, never a path or repository name.
- **The bucket is the source of truth; local data is disposable.** State the
  manager cannot rebuild from Git is a document in the fleet state
  (`src/state/`, see `docs/state.md`), changed through `mutateState` or
  `refresh` then `push`, never a new file under the home directory. The
  configuration says where the bucket is and every command is passed its
  credentials in the environment (`src/state/connection.ts`). Only the
  homelab CLI reads the state and looks for a project's `fleet.json`;
  launchers and the worker probe run under Node and use the copy converge
  installs, so nothing they import may load `bun:sqlite`.
- Secrets are read by purpose through `src/secrets.ts`. Never put a secret in
  argv, a report, a log or the fleet configuration.
- Diagnostics are read-only. Use stable check IDs and structured remedies;
  never serialize raw subprocess output, environment, SSH config or auth
  responses.
- Keep the CLI flat: short names such as `converge`, `check` and `proxy`.
  Add flags, not aliases or nested groups. Old names (`fleet-*`, `sync`,
  `t3-apply`, `t3-reconcile`, `converge-local`, `accounts`, `cliproxy`) are not
  commands.
- **Coding agents are not homelab's.** T3 Code installs, updates and signs in
  every agent CLI on the machine it runs on. homelab pins none, renders no
  agent profile, starts none through a launcher and writes no provider
  instance into T3's settings. The CLI proxy only gathers the usage of the
  accounts added to it; nothing authenticates through it.
- **Behaviour is specified in Gherkin.** Every test of the TypeScript is a
  scenario under `features/` (read `features/README.md` first): the feature
  says what is true in the product's words and carries its inputs and expected
  values; the step definitions beside it hold the mechanics. Do not add a
  `*.test.ts` that is not an area's `features.test.ts`. Scenarios inject every
  subprocess, run against `examples/fleet.json` (without the bucket it names)
  and never contact a real machine. Run `bun run check` before pushing. Verify
  bootstrap changes with `HOMELAB_TEST_FRESH_BOX=1 bun test
features/fresh-box`, which bootstraps a disposable Ubuntu machine over SSH
  from the `HEAD` commit; CI runs it every night, not on a pull request.
- **CI has hard time limits.** A pull request's checks finish in two minutes,
  a release in five and the night in thirty; every job is stopped at its
  tier's limit (`timeout-minutes`, planned by `.github/scripts/affected.ts`).
  A check that does not fit moves to a slower tier, never to a longer limit.
  Weigh a new feature directory in `WEIGHT` there, so the shards stay even.
  A failure of a release or the night is queued as an issue by
  `.github/scripts/ci-issues.ts`: pick those up before new work.
- **A pull request merges itself and is released.** Open the pull request ready (a draft is never merged), with a
  Conventional Commits title: it becomes the squash commit and picks the
  version. It merges when the one required check passes, CI runs again on
  `main` and the release follows (`features/rules/pull-requests.feature`).
  Before starting work, check whether a workflow is failing on `main`
  (`gh run list --branch main`); fix it with a pull request. Something you find and do not fix is an
  issue too, not a note in a pull request.
