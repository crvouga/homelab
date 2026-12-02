import { expect } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { inferenceFailure } from '../../../src/agents/fleet-verify';
import {
  providerFailureCode,
  providerHttpFailure,
} from '../../../src/agents/provider-errors';
import { select } from '../../../src/agents/registry';
import { inferenceRequest } from '../../../src/agents/verify';
import {
  VERIFY_MAX_AGE_MS,
  cachedCheck,
} from '../../../src/agents/verify-cache';
import type { Check } from '../../../src/types';
import { steps } from '../../support/gherkin';
import { part, type AgentsWorld } from './world';

export const providers = steps<AgentsWorld>();
const { Given, When, Then } = providers;

// ── Failure codes ────────────────────────────────────────────────────────

const failure = part(() => ({
  code: undefined as string | undefined,
  check: undefined as Check | undefined,
}));

When(
  'the gateway rejects a verification request with the status {int}',
  (world, status: number) => {
    failure(world).code = providerFailureCode(providerHttpFailure(status));
  }
);

When(
  /^a verification request fails with an? (Error|TypeError) that says "([^"]*)"$/,
  (world, kind: string, message: string) => {
    failure(world).code = providerFailureCode(
      kind === 'TypeError' ? new TypeError(message) : new Error(message)
    );
  }
);

Then('the failure is reported as {string}', (world, code: string) => {
  expect(failure(world).code).toBe(code);
});

When(
  'the inference check of {string} fails with {string}',
  (world, provider: string, code: string) => {
    failure(world).check = inferenceFailure(provider, code);
  }
);

Then('the check has the status {string}', (world, status: string) => {
  expect(failure(world).check!.status).toBe(status as Check['status']);
});

Then(
  'the remedy of the check names {string} in {string}',
  async (world, heading: string, document: string) => {
    expect(failure(world).check!.remedy?.action).toContain(`"${heading}"`);
    expect(failure(world).check!.remedy?.action).toContain(document);
    // The section it points to exists.
    const text = await readFile(
      resolve(import.meta.dir, '../../..', document),
      'utf8'
    );
    expect(text).toMatch(new RegExp(`^#+ ${heading}$`, 'm'));
  }
);

// ── Inference requests ───────────────────────────────────────────────────

const inference = part(() => ({
  request: undefined as ReturnType<typeof inferenceRequest> | undefined,
}));

When(
  'the inference request of {string} on the machine {string} through the proxy is built',
  (world, tool: string, machine: string) => {
    inference(world).request = inferenceRequest(select(machine, tool, 'proxy'));
  }
);

Then('it is sent to {string}', (world, path: string) => {
  expect(inference(world).request!.path).toBe(path);
});

Then('its body is:', (world, body: string) => {
  expect(inference(world).request!.body).toEqual(JSON.parse(body));
});

// ── Remembered verification ──────────────────────────────────────────────

const remembered = part(() => ({
  directory: undefined as string | undefined,
  name: '',
  outcome: 'passed',
  reusable: true,
  runs: 0,
  result: undefined as Check | undefined,
}));

/** A new directory for the scenario: never the machine's own. */
async function directory(world: AgentsWorld): Promise<string> {
  const state = remembered(world);
  if (!state.directory) {
    const created = await mkdtemp(join(tmpdir(), 'verify-cache-'));
    world.defer(() => rm(created, { recursive: true, force: true }));
    state.directory = created;
  }
  return state.directory;
}

async function verify(
  world: AgentsWorld,
  key: string,
  now: number,
  bypass = false
): Promise<void> {
  const state = remembered(world);
  state.result = await cachedCheck(
    state.name,
    key,
    async () => {
      state.runs++;
      return state.outcome === 'passed'
        ? { id: 'provider:x:inference', status: 'pass', summary: 'ok' }
        : { id: 'provider:x:inference', status: 'fail', summary: 'BAD' };
    },
    {
      directory: await directory(world),
      now,
      ...(bypass ? { bypass } : {}),
      ...(state.reusable ? {} : { reuse: () => false }),
    }
  );
}

Given(
  'a verified pass is remembered for {int} hours',
  (_world, hours: number) => {
    expect(VERIFY_MAX_AGE_MS).toBe(hours * 60 * 60 * 1000);
  }
);

Given(
  /^the check "([^"]*)" (passed|failed) with the key "([^"]*)" at (\d+) ms(, as a pass that must not be reused)?$/,
  async (
    world,
    name: string,
    outcome: string,
    key: string,
    now: number,
    single?: string
  ) => {
    Object.assign(remembered(world), { name, outcome, reusable: !single });
    await verify(world, key, Number(now));
  }
);

When(
  /^it is verified again with the key "([^"]*)" at (\d+) ms(, ignoring what is remembered)?$/,
  async (world, key: string, now: number, bypass?: string) => {
    await verify(world, key, Number(now), Boolean(bypass));
  }
);

Then(/^it has been verified (\d+) times? in all$/, (world, count: number) => {
  expect(remembered(world).runs).toBe(Number(count));
});

Then('the result passes', (world) => {
  expect(remembered(world).result!.status).toBe('pass');
});

Then('the result says it was reused from the verify cache', (world) => {
  expect(remembered(world).result!.reused).toBe('verify-cache');
});

Then('the result says how long it took', (world) => {
  expect(remembered(world).result!.durationMs).toBeGreaterThanOrEqual(0);
});

Then('the result does not say it was reused', (world) => {
  expect(remembered(world).result!.reused).toBeUndefined();
});

Then('the summary of the result contains {string}', (world, text: string) => {
  expect(remembered(world).result!.summary).toContain(text);
});
