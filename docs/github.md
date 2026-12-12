# GitHub on every node

Every node, the manager and each worker, signs in to GitHub from a stored
credential. When a fresh worker has no stored token, an interactive converge starts
GitHub's device authorization flow on that worker. Approve the device as
the declared fleet login in your browser. The worker stores its own login
and sync verifies it in the same run. Other workers cannot reuse that
device authorization. Unattended runs use existing credentials.

## Where the token is

The token is the declared secret `github-token`, read through the secrets
provider your `fleet.json` names, like every other secret:

| Provider | Shared token                                                              | Per-node token (`"credential": "per-node"`) |
| -------- | ------------------------------------------------------------------------- | ------------------------------------------- |
| `env`    | `HOMELAB_SECRET_GITHUB_TOKEN`                                             | `HOMELAB_SECRET_GITHUB_TOKEN_<NODE>`        |
| `file`   | `github-token`                                                            | `github-token-<node>`                       |
| `sops`   | key `github-token`                                                        | key `github-token-<node>`                   |
| `vault`  | `locations["github-token"]`, or field `GITHUB_TOKEN` beside the proxy key | the same location, field `<FIELD>_<NODE>`   |

The login it must belong to is `worker.githubLogin`.

## The `github` block

All of it is optional:

```json
"github": {
  "manager": "fleet",
  "credential": "shared",
  "scopes": ["repo", "workflow"],
  "repositories": ["example-org/app"],
  "organizations": ["example-org"],
  "sandbox": "example-org/sandbox"
}
```

- `manager`: `"fleet"` (the default) signs the manager in as the fleet login,
  like a worker. `{ "login": "…" }` names a person's own login: it is checked
  and never replaced.
- `credential`: `"shared"` (one token) or `"per-node"` (individually revocable).
  User credentials for the same login share quota, even on separate nodes.
- `scopes`, `repositories`, `organizations`: what `github:permissions` and
  `github:org-access` hold the token to.
- `sandbox`: the repository `check-github` may use.

## Shared GitHub reads

With a declared Git identity, converge installs private helpers under
`~/.local/share/homelab/github/` and marked instructions for Codex and Claude.
Run `python3 ~/.local/share/homelab/github/quota.py [seconds] [end_epoch]`
for recent T3 response counts, quota snapshots by resource and reset, and
local pause spans. Missing traces are not evidence of zero traffic. Counts
are not points. Use `gh api rate_limit` for a current CLI snapshot too.

`python3 ~/.local/share/homelab/github/read.py OWNER/REPO NUMBER` reads PR
state; `OWNER/REPO FULL_SHA ci.yml` reads the latest matching workflow run.
These background reads serialize locally and use gh's 30-second HTTP cache.
Exit 75 means defer until the returned Unix `retryAt`; honor that across
callers. Only the helper observes this cooldown and 10% reserve. It never
intercepts writes, changes authentication or controls T3's native requests.

Headless Ubuntu workers also load `t3-github.mjs` in the native `t3 serve`
process. The play probes the pinned executable before changing its user unit.
The `t3code-headless.service.d/60-homelab-github.conf` drop-in survives a
base unit rewrite by an older deployment. Converge checks the effective
systemd environment after reload. A pending restart is not activation.
The module removes its own preload from the environment inherited by tools.
It shares up to 64 successful GitHub.com GraphQL PR reads for 30 seconds
in process memory, keyed by a digest of headers and body. Writes clear the
cache before and after dispatch. Errors and `no-store` responses are not
cached. Replayed JSON does not replay old quota headers. On exhaustion,
subsequent GraphQL reads on that credential return a local 429 through
the reset or Retry-After plus jitter. No automatic retry or credential
fallback is added. This does not enforce a fleet-wide reserve.

`journalctl --user -u t3code-headless.service -g '^homelab-github:'`
shows startup and cumulative outbound, joined, reused, deferred and limited
read counts. Compare these to server spans: a cached response or local
cooldown is still a T3 span. Check for nonzero `sent` during PR activity
after an upgrade. Desktop clients, including the signed manager app, do not
load the worker module. To roll back, retire the drop-in through Ansible,
reload the user manager and restart when idle. The packaged executable
and database are unchanged.

## How a node is signed in

`bootstrap/worker-github.ts` runs at every `sync` and, on a worker, every
ten minutes from the user timer `personal-worker-github`. It is apart from the
Vault renewal (`personal-worker-auth`): one failing never stops or hides the
other. It signs gh in with the stored token when the node is not signed in, or
when the stored token differs from the one gh holds and is valid for the
declared login. git asks gh for the token at every use
(`credential.https://github.com…helper = !gh auth git-credential`, set by
`ansible/github/git.yml` with the identity of the `git` block on every node),
so a replaced token reaches git with no change and no second copy on disk.

A `sync` fails with `github:sync` when the node cannot be signed in.

## Rotating the token

1. Issue a new token for the fleet login and put it in the store as
   `github-token`.
2. Run `sync` (the canary worker first, as always), or wait up to ten
   minutes for every node's timer. Each node adopts the new token while the old
   one still works.
3. When `github:token-current` passes on every node, revoke the old token.

## Checks

| Check                   | What it says                                                                                                                                                            |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth:github`           | gh answers `auth status` in this context.                                                                                                                               |
| `github:principal`      | The node is signed in as its declared login (the fleet login, or the manager's personal one).                                                                           |
| `github:token-current`  | The node uses the token the store holds now (`GITHUB_TOKEN_STALE` otherwise). Not reported for a personal login.                                                        |
| `github:permissions`    | The token has every declared scope and can push to every declared repository (`GITHUB_PERMISSION_MISSING: …`). Warns for a fine-grained token, which reports no scopes. |
| `github:expiry`         | Warns 14 days before the token expires, fails 3 days before.                                                                                                            |
| `github:rate-limit`     | Warns below 20 % of the rate limit left, with the reset time.                                                                                                           |
| `github:org-access`     | Single sign-on has authorised the token for each declared organisation.                                                                                                 |
| `github:git-credential` | git asks gh for its GitHub credential.                                                                                                                                  |
| `worker:github-sync`    | Why a worker is not signed in: `GITHUB_TOKEN_MISSING`, `GITHUB_TOKEN_REJECTED`, `GITHUB_LOGIN_MISMATCH`, `GITHUB_UNREACHABLE`.                                          |
| `github:workflow`       | From `check-github`: the first step of clone, branch, commit, push, pull request, checks and comment that failed.                                                       |

## Verifying the whole workflow

`homelab check-github` runs, from the machine it is started on, what an
agent does on the sandbox repository: clone, a uniquely named branch, an empty
commit with the configured identity, push, a draft pull request, a read of its
checks, a comment. It then closes the pull request and deletes the branch,
whatever failed, and reports anything it could not remove.

## Not yet

- Short-lived GitHub App installation tokens minted by the manager.
- A container registry, package registry and tool installer adapter: today
  only git takes its credential from gh.
- A launchd timer for the manager: it is signed in at every `sync`.
- `check-github` runs on the machine it is started on; `--node` and a
  scheduled run are not there yet.
