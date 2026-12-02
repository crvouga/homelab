# Provider accounts

**The rule.** Provider accounts exist only as the CLI proxy's credential files
on the manager. Every node and IDE gets a view derived from them, and nothing
on a node holds a provider login of its own. T3 offers one instance per
account, named `<Provider> <account email>`, and every launcher reaches the
provider through the proxy.

## The roster

```sh
npx @crvouga/homelab accounts            # provider, index, label, state, cooldowns and when they clear
npx @crvouga/homelab accounts --diff     # and what this machine offers against it
```

Each account has one state, derived from its credential file and the proxy's
management API:

| State             | Meaning                                                                    |
| ----------------- | -------------------------------------------------------------------------- |
| `usable`          | Serves requests                                                            |
| `cooling-down`    | The provider limited it; `until` says when it clears, when the proxy knows |
| `refresh-failing` | Its token refresh fails for now, and its access token is still valid       |
| `needs-login`     | The provider refused its refresh token: only signing in again helps        |
| `removed`         | Disabled on the proxy                                                      |

The proxy also holds back single models: an account out of quota for one
model still serves its others. Such an account stays `usable`, and its
`cooldowns` name each model held back, the proxy's reason (`quota`,
`payment_required`, …) and `until`. `proxy:account:<provider>` says so in its
summary: "account 1 cooling-down on MODEL until …".

The index of an account is its position among its provider's accounts, sorted
by sign-in email. Checks name accounts by provider and index only.

The **roster version** is a digest of the routing prefixes of the accounts.
The manager computes it from the credential files and every node from the
proxy's model list, so the two agree exactly when a node offers what the
proxy holds.

## Checks

| Check                              | Fails when                                                                                             |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `proxy:account:<provider>`         | The provider has no usable account; it warns below `services.proxy.accounts.minimumUsable` (default 2) |
| `accounts:roster-current`          | The node offers another roster version than the proxy's                                                |
| `accounts:native-login`            | (warns) An agent CLI on the node keeps a provider login of its own                                     |
| `proxy:reachable-from`             | The node gets no answer from the proxy; it warns above two seconds                                     |
| `agent:<tool>:account-<n>:session` | (passes) The proxy holds the account; no provider is called (see below)                                |
| `agent:<tool>:removed-<n>:session` | The node still offers an instance for an account the proxy no longer holds                             |
| `t3:models`                        | (warns) An account's instance shows or starts on a model its account does not serve                    |

**A routine check never calls a provider.** `agent:<tool>:account-<n>:session`
proves the proxy holds the account (it is on the roster) and nothing more:
many accounts behind one gateway and one egress address, probed on a
schedule from every node, is the pattern that gets accounts flagged. What an
account can do right now is `proxy:account:<provider>`, read on the manager
from the credential files and the proxy's management API: `cooling-down`
(with `until`), `needs-login` or `refresh-failing`. The `agent:<tool>:session`
checks start each tracked launcher with `--version`, which proves the launcher,
the node's Vault session, the rendered profile and the pinned binary, and
`provider:<route>:inference` lists the gateway's models and checks the
declared one is served. To make a real request on purpose, run a tracked launcher
(`agents/*-proxy.ts`) yourself with a prompt.

T3 Code's "Usage providers" panel shows "No limits reported" for the two
fleet-wide instances (`Grok CLI Proxy`, `OpenCode CLI Proxy`): they run through
the shared proxy and hold no provider login of their own, so T3 has no limits to
read. It is expected and not a fault.

A person who sees an account in trouble reads `homelab accounts`; a provider
that asks for a verification is dealt with at the provider.

Results are cached under a key that holds the roster version and the version
of the client key, so any account change or key rotation re-verifies at once.

## Models per account

Accounts of one provider are not entitled to the same models. Each tool has
preferred defaults, in order (`proxy.accounts` in `agents/registry.json`): an
account's launcher and its T3 instance start on the first one the account
serves. In T3, an account's instance hides the models of T3's catalogue that
its account does not serve (`providerModelPreferences` in T3's settings), so
it shows only what works; `sync` writes that, and shows a model again
when the account serves it. T3 opens an instance on its own catalogue's
default when the account serves it, and on the first preferred default
otherwise.

`t3:models` warns with `T3_MODELS_MISMATCH` when an account serves none of
its tool's preferred defaults (it then starts on its first model by name) or
nothing of T3's catalogue.

## When T3 asks for sign-in on several machines

Start on the manager, in the project that pins homelab. To list the sign-ins
that need attention across providers, run:

```sh
npx @crvouga/homelab accounts --auth-plan --json
```

If the command reports an error or the roster is unavailable, resolve that
before interpreting an empty list. For each result, check the current account
label with `homelab accounts` before renewing it. Use the provider's documented
sign-in method for the client, account plan and intended use. Where the
provider permits proxy access, renew the account once on the manager using
the command below. Complete consent and any MFA yourself. Homelab then
propagates the instance configuration to the workers. Where the provider
requires its own client, complete its sign-in there. A successful proxy login
alone does not establish permission to use a subscription through a proxy.

**Antigravity is not routed through the proxy.** A Google subscription used
through a third-party gateway risks the account, so no Antigravity credential
is given a model prefix, offered in T3 or verified. A credential that is still
on the proxy is removed with `homelab accounts --remove antigravity N`; use
Google's own client for Antigravity.

## Adding, signing in again, removing

```sh
npx @crvouga/homelab accounts --add claude
npx @crvouga/homelab accounts --relogin codex 2
npx @crvouga/homelab accounts --remove codex 2
```

A sign-in writes into a staging directory beside the credentials; only a
complete credential is moved in, with one rename, so an interrupted sign-in
leaves nothing behind. Routing prefixes are applied in the same command. Every
change is then propagated to every node.

## Propagation without a full sync

```sh
npx @crvouga/homelab converge --only accounts
```

On the manager and every worker at once, each node re-reads the proxy's
roster and rewrites only its per-account T3 instances and the models each
shows. T3 watches its settings, so nothing restarts and no running turn ends. Instance ids derive
from the account's routing prefix and stay the same. A node that cannot be
reached catches up on the next propagation or sync; until then
`accounts:roster-current` reports the version it has.

## Choosing an account

Unpinned requests go through a loopback relay on every node. When the fleet
declares a policy for a provider, the relay picks the account of each request:

```json
"services": {
  "proxy": {
    "endpoint": "https://cli-proxy.example.com",
    "accounts": {
      "minimumUsable": 2,
      "selection": {
        "codex": { "strategy": "fill-first", "order": ["a@example.com"] }
      }
    }
  }
}
```

| Strategy                 | Order                                            |
| ------------------------ | ------------------------------------------------ |
| `fill-first`             | The same order for every request                 |
| `round-robin`            | Each request starts one account further along    |
| `least-recently-limited` | The account limited longest ago (or never) first |

The order is the accounts `order` names, in that order, then the others in
the order of their routing prefix. A quota or authentication refusal sends
the request on to the next account, and the refused one cools down for its
`Retry-After` (a minute without one). Without a policy the proxy's own
fill-first pool chooses. An instance pinned to one account answers "This
account is cooling down until …" and names the other instances of its
provider.

## Proxy outages

Every relayed launch (Claude, Codex and Gemini, pinned or not)
retries a proxy that does not answer for about a minute. If it stays down,
the agent gets one distinct, retryable error: "The CLI proxy has been
unreachable since …".

## Checkpoints and the proxy state

Each checkpoint records a short digest of every credential's refresh token,
never the token. After restoring an older checkpoint, `restore-verify
RESTORED --newest NEWEST` names exactly the accounts whose refresh token the
provider has since replaced (`needs-login: <provider> <index>`).

`cliproxy/scripts/lease.py` is a fencing lease on the proxy state: a second
proxy cannot take it while the first holds it, and taking over an expired
lease fences the old holder.

## Client keys

`homelab proxy issue-key|rotate-key|retire-key|revoke-key NODE` keep one
proxy client key per node in the manager's key ring. A rotation keeps the old
key accepted until `retire-key`, so no running agent fails while nodes move
over. Revoking one node's key leaves the others working.
`homelab proxy client-keys` reports each node's key by fingerprint only.

## Not yet done

- The proxy does not notify anyone when an account turns `needs-login`, and
  no watcher on the manager triggers propagation or a checkpoint when a
  credential file changes. Run `converge --only accounts` or
  `accounts` instead.
- Nothing forces a refresh of every account after a restore. The digest
  comparison above is offline.
- The lease is not yet taken by the proxy service at start, and its
  production store (the checkpoint bucket) is not wired.
- Per-node client keys are not yet distributed to nodes through the secrets
  provider, so nodes still present the shared key. No
  `proxy:client-key-current` check exists yet.
- OpenCode and Grok read the proxy's address from rendered configuration and
  are not relayed yet. There is no warm standby proxy.
- The selection policy is applied by the client relay; the proxy itself stays
  fill-first.
- A sign-in uses the provider's device code where the proxy offers one.
  Other providers print a callback URL, and no loopback forward is managed
  for them.
