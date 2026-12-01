# Features

What homelab does is specified here, in Gherkin. A `.feature` file says what
is true in the words of someone who runs a fleet; the step definitions beside
it hold the mechanics. The TypeScript has no other tests; the CLI proxy's
Python package keeps its own under `cliproxy/tests`.

```sh
bun test                                 # every feature
bun test features/state                  # one area
HOMELAB_TEST_FRESH_BOX=1 bun test features/fresh-box
HOMELAB_TEST_AGENT_BOX=1 bun test features/monitoring
HOMELAB_TEST_TAILNET_BOX=1 bun test features/tailnet-box
HOMELAB_TEST_PROXY_BOX=1 bun test features/accounts
```

## Layout

| Path                       | What                                                                       |
| -------------------------- | -------------------------------------------------------------------------- |
| `<area>/*.feature`         | The specification of one area                                              |
| `<area>/steps.ts`          | That area's step definitions and its world (or `steps/*.ts` when large)    |
| `<area>/features.test.ts`  | Three lines that hand the area's features and steps to `bun test`          |
| `<area>/support/`          | Stand-ins and fixtures only that area uses                                 |
| `support/gherkin.ts`       | The runner: `steps()`, `World`, `DataTable`, `runFeatures()`               |
| `support/commands.ts`      | `Commands`: a scripted stand-in for every subprocess                       |
| `support/command-steps.ts` | Steps that say what each command answers, shared by areas that need them   |
| `support/fixtures.ts`      | A sample worker, commit and checkout                                       |
| `support/setup.ts`         | Loaded before every run: an empty fleet state and the example `fleet.json` |

Steps are scoped to their area: two areas may word a step the same way.

## Writing a feature

- **Say what is true, not how it is checked.** `Then the worker is refused` and
  not `Then parseWorker throws`. Use the words of the product: manager,
  workers, fleet configuration, fleet state, bucket, revision.
- **A scenario is a rule with an example.** Its name states the rule. Put the
  reason under the name when it is not obvious; that is where the comment of
  the test it replaces belongs.
- **Given** sets up a situation, **When** is the one thing that happens,
  **Then** is what can be observed afterwards. One `When` in a scenario.
- **Values live in the feature.** Inputs and expected results are written in
  the scenario: in the step, in a table, or in a doc string. A step must not
  hide them in code behind a name like `the usual fixture`.
- **A table of cases is a `Scenario Outline`.** Several inputs that follow one
  rule are rows of `Examples`, not copies of a scenario.
- **Shared situation is a `Background`,** or a `Rule` with its own background.
- **A `Then` asserts exactly what it says,** and nothing more quietly. If it
  says a file holds no secret, it reads the file.

## Writing steps

```ts
import { expect } from 'bun:test';
import { World, steps, type DataTable } from '../support/gherkin';

export class StateWorld extends World {
  report?: Report;
}
export const state = steps<StateWorld>();
const { Given, When, Then } = state;

Given('a bucket that holds no fleet state', (world) => { … });
When('the operator runs {string}', async (world, command: string) => { … });
Then('the report lists these checks:', (world, table: DataTable) => { … });
```

- A step gets the scenario's world, then what its expression captured
  (`{string}`, `{int}`, `{float}`, `{word}`, or the groups of a regular
  expression), then the table or doc string under it.
- Every scenario gets a new world. Anything to undo goes through
  `world.defer(() => …)`: temporary directories, environment variables, a
  changed working directory.
- Nothing real runs. A subprocess is answered by `Commands`, and no scenario
  contacts a machine, a bucket or an account. The exceptions say so in a tag
  and are skipped unless asked for: `@fresh-box` (a disposable container),
  `@agent-box` and `@tailnet-box` (disposable systemd machines, the second
  on a private tailnet with a self-hosted control plane), `@proxy-box` (the
  pinned CLI proxy in a container, with a stand-in provider), the Litestream
  scenarios in `state/`, and the `@ansible` scenarios in `agents/` and
  `github/`, which run a play against a directory of their own.
- Keep a step short and reusable. When two steps differ by a value, capture
  the value.

## Tags

A scenario that cannot run everywhere says so in a tag, and is reported as
skipped where it cannot.

| Tag            | Runs                                                                                           |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `@slow`        | With ten times the area's timeout                                                              |
| `@fresh-box`   | When `HOMELAB_TEST_FRESH_BOX` is set; needs Docker and an SSH client                           |
| `@agent-box`   | When `HOMELAB_TEST_AGENT_BOX` is set; needs Docker that can run systemd                        |
| `@tailnet-box` | When `HOMELAB_TEST_TAILNET_BOX` is set; needs Docker that can run systemd and `openssl`        |
| `@proxy-box`   | When `HOMELAB_TEST_PROXY_BOX` is set; needs Docker with host networking (Linux)                |
| `@litestream`  | Where the pinned Litestream is installed; required in CI                                       |
| `@s3`          | Where `HOMELAB_TEST_S3` names a throwaway S3 service                                           |
| `@vault`       | Where `vault` is on PATH, or `HOMELAB_TEST_VAULT=required`; a dev server                       |
| `@ansible`     | Where `uv` is on PATH, or `HOMELAB_TEST_ANSIBLE=required`; the locked Ansible project          |
| `@required`    | Only where `HOMELAB_TEST_LITESTREAM=required`, to prove nothing was skipped                    |
| `@t3-desktop`  | On macOS with `HOMELAB_TEST_MANAGER_DESKTOP` set; stages the pinned app temporarily            |
| `@macos`       | On macOS only; the manager job of CI runs them                                                 |
| `@posix`       | Not on Windows                                                                                 |
| `@systemd`     | With `HOMELAB_TEST_SYSTEMD=1` on Linux with a user systemd manager; disposable test units only |
| `@linux`       | On Linux only                                                                                  |
| `@bash`        | Where `/bin/bash` exists                                                                       |
| `@zsh`         | Where `/bin/zsh` exists                                                                        |
| `@pwsh`        | Where `pwsh` is on PATH, or `HOMELAB_TEST_PWSH=required`; the machine's own PowerShell         |
