# Releasing

homelab is published to npm as `@crvouga/homelab`. The package is how
homelab is used: a fleet is a project that depends on it and runs `homelab`
from there (see the [README](../README.md#how-you-use-it)). Nobody clones this
repository to run a fleet.

```sh
npm install --save-dev --save-exact @crvouga/homelab
npx @crvouga/homelab converge
```

The package ships the TypeScript sources, the Ansible policy, the bootstrap
scripts and the proxy scripts, because the CLI reads them at run time. Node
will not run TypeScript from `node_modules`, so the `homelab` entry is a small
JavaScript launcher (`bin/homelab.mjs`) that runs the CLI on the Bun this
release pins (a dependency of the package), falling back to a Bun on `PATH`.

Machines do not run the package. `sync` rebuilds every machine from one
git commit of this repository, and the package says which: the Release
workflow writes the commit it publishes from, and that commit's date, into
the package's `package.json` as `gitHead` and `gitCommittedAt`
([`src/package-info.ts`](../src/package-info.ts) reads them). Run
from the package, `sync` fetches that commit from the repository
`fleet.json` names under `source` into a cache the manager owns, and converges
the manager and every worker from checkouts of it. So a version of the package
is a revision of the fleet, and the commit a release names must stay reachable
in the source repository.

## What a release is

Every merge to `main` is a release. When CI passes on `main`, the
[Release workflow](../.github/workflows/release.yml) picks the next version from
the commits since the newest `vX.Y.Z` tag (or, before there is one, the newest
version on npm)
([`bootstrap/release-version.ts`](../bootstrap/release-version.ts)), publishes it
to `@crvouga/homelab` with provenance, pushes the tag and creates the GitHub
Release. The commit messages choose the bump:

| Commits since the last tag                     | Bump                                 |
| ---------------------------------------------- | ------------------------------------ |
| any `feat!:`, `fix(x)!:` or `BREAKING CHANGE:` | major (minor while the major is `0`) |
| otherwise any `feat:`                          | minor                                |
| otherwise                                      | patch                                |

`package.json` stays at `0.0.0-development` and carries no `gitHead` or
`gitCommittedAt`; the workflow stamps the version, the commit and its date
into the package it publishes, so
nobody edits a version or runs `npm publish` by hand after the one-time setup
below. Merges that land while a release runs
wait, and the newest one releases everything since the last tag. A run that
cannot release because publishing was never set up (no tag and nothing on
npm) fails, and the run summary says why; a merge with nothing new to release
passes and says so. Re-running a
release whose version is already on npm skips the publish and finishes the tag
and GitHub Release, whether all its jobs or only the failed ones are re-run: a
`HEAD` that carries its tag but has no GitHub Release is released again.

Nothing is published until the release has been tried. The workflow packs
the package once, then, for that commit and that tarball, installs it in an
empty directory, the way a fleet project does, and runs `homelab --version`
and `homelab state --example` on Node 22 and 24
([`bootstrap/package-smoke.ts`](../bootstrap/package-smoke.ts)): a broken bin
path or a file missing from `files` fails here.

Only when that passes is that same tarball published, and the GitHub Release
gets notes written from the Conventional Commits since the last release
([`bootstrap/release-notes.ts`](../bootstrap/release-notes.ts)). A commit
whose change restarts T3 on the workers, and so ends the agent turns running
there, says so in a `Worker-Restart: <reason>` footer, and the notes list it
first.

There is no `next` channel yet: publishing uses npm Trusted Publishing, which
can publish but cannot move a dist-tag, and moving one would need an npm
token stored in CI. The real machines (the [Ubuntu VM test](../.github/workflows/vm.yml),
the [tailnet test](../.github/workflows/tailnet.yml) and the fresh workers of
the [Nightly workflow](../.github/workflows/nightly.yml)) do not hold a
release: a release is checked and published within five minutes of the merge,
and those machines test every night what was published. A failure there is
queued as an issue (`CI failure: vm / vm`, `CI failure: nightly / fresh-box`,
...) and is fixed by the next pull request.

A hand-pushed tag still works and publishes exactly that version:

```sh
git tag vX.Y.Z && git push origin vX.Y.Z
```

CI never receives an npm token: it publishes through npm Trusted Publishing
(OIDC).

## When a release fails

A release that fails publishes nothing, and neither does any merge after it
until one passes: npm stays at the last version. The failed job opens or
updates one issue, `CI failure: publish / <job>`, and the next release that
passes that job closes it. `gh run list --workflow release.yml` finds the
run. A failed VM test keeps its redacted results and the guest's logs as an
artifact of its run (`gh run download <run>`). The next passing release publishes everything
since the last tag. The same holds for CI on `main`, which the release waits
for. CI on `main` is the release tier: every job is stopped after five
minutes, and a stopped job fails and is queued like any other.

A pull request is merged by a workflow, and a merge made with a workflow's
own token starts no CI on `main`. [`catch-up.yml`](../.github/workflows/catch-up.yml)
starts it when the newest commit on `main` has no run: each time a pull
request opens (called by `auto-merge.yml`) and once a day. A run started that
way starts no workflow when it ends either, so its last job starts the
release once every job passed. A merge is therefore released after the next
pull request opens, or within a day. With an `AUTO_MERGE_TOKEN` secret (a
maintainer's token) the merge itself starts CI and the release at once.

`Publish to npm` failing with `E404 Not Found - PUT` after provenance was
signed means npm does not trust the workflow that asked: the trusted
publisher names another repository or workflow file, as after the repository
moves. Run `bun run bootstrap` from `main`: it makes `release.yml` of the
repository in `package.json` a trusted publisher and revokes any that name
something else, which could otherwise still publish. Then re-run the release:
npm validates a new trusted publisher on its first publish, which it expects
within two days.

## One-time setup

npm can publish new versions through OIDC but cannot create a package that does
not exist yet. One command does the one-time work with your own npm login, from
`main` with a clean tree:

```sh
bun run bootstrap
```

It signs in to npm (browser approval), runs `bun run check`, publishes the
seed version from a throwaway checkout of `HEAD` (so your working tree is
never edited), makes `release.yml` the package's trusted publisher, and tags
that version on the commit npm recorded. A new package starts at `0.1.0`. A
package that replaces another (`@crvouga/dev-fleet`) starts at the next patch
after that package's newest version, so the new name continues the line the
tags already follow. When npm recorded no commit, there is nothing to tag:
until the first tag exists, the Release workflow counts from the newest
version on npm and every commit up to `HEAD` picks the bump. Every step measures first and skips what is already done,
so run it again after any interruption. It needs npm 11.10 or newer (for
`npm trust`) and an npm account that owns the `@crvouga` scope. Flags: `--yes`
skips the confirmation, `--skip-check` skips `bun run check`.

Verify from a machine that has never seen the package:

```sh
npx --yes @crvouga/homelab --version
```

If `npm trust` is unavailable, set the publisher in the browser instead:
<https://www.npmjs.com/package/@crvouga/homelab/access> → Trusted Publisher →
GitHub Actions → organization `crvouga`, repository `homelab`, workflow
filename `release.yml`, environment empty.

## Why the package looks like this

- `files` is an allow-list; tests and Python caches are excluded. `features/rules/package.feature`
  fails if a file the CLI reads is missing from the tarball.
- `bun` is a dependency pinned to the same version as `packageManager` and the
  `mise.toml` pin; bump the three together.
- The provenance statement links each version to the workflow run that built it.
