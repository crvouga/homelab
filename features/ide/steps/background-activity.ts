import { expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDefinition } from '../../../src/definition';
import {
  backgroundActivityChecks,
  declaredProfile,
  type BackgroundActivityOptions,
} from '../../../src/t3/background-activity';
import type { BackgroundProfile } from '../../../src/ide/definition';
import { succeeded } from '../../support/commands';
import { ide, ROOT, type IdeWorld } from './world';

const { Given, When, Then } = ide;

/** A T3 server on this machine that answers from memory. */
interface Server {
  /** What `server.getSettings` reports: a profile, no setting, or silence. */
  reports: { profile: string } | 'no-setting' | 'silent';
  ignoresChange: boolean;
  /** The patches `server.updateSettings` was sent. */
  changes: unknown[];
  /** The `--scope` arguments of each session issued. */
  scopes: string[][];
}
const servers = new WeakMap<IdeWorld, Server>();
const definitions = new WeakMap<IdeWorld, Record<string, unknown>>();
const declared = new WeakMap<IdeWorld, BackgroundProfile | undefined>();

const server = (world: IdeWorld): Server => {
  let found = servers.get(world);
  if (!found) {
    found = {
      reports: { profile: 'balanced' },
      ignoresChange: false,
      changes: [],
      scopes: [],
    };
    servers.set(world, found);
    wire(world, found);
  }
  return found;
};

const definition = (world: IdeWorld): Record<string, unknown> => {
  let found = definitions.get(world);
  if (!found) {
    found = JSON.parse(
      readFileSync(join(ROOT, 'examples/fleet.json'), 'utf8')
    ) as Record<string, unknown>;
    definitions.set(world, found);
  }
  return found;
};

function wire(world: IdeWorld, state: Server): void {
  world.commands.answer(
    (command) => command.slice(1, 4).join(' ') === 'auth session issue',
    (command) => {
      state.scopes.push(
        command.filter((_word, at) => command[at - 1] === '--scope')
      );
      return succeeded(
        JSON.stringify({ sessionId: 'session-1', token: 'tok' })
      );
    }
  );
  world.commands.answer(
    (command) => command.slice(1, 4).join(' ') === 'auth session revoke',
    succeeded()
  );
}

function options(world: IdeWorld): BackgroundActivityOptions {
  const state = server(world);
  return {
    home: '/machine/.t3',
    read: async () =>
      JSON.stringify({ version: 1, origin: 'http://127.0.0.1:3773' }),
    transport: {
      post: async () => ({ ticket: 'ticket' }),
      call: async (_url, message, id) => {
        const { tag, payload } = message as unknown as {
          tag: string;
          payload: { patch?: { backgroundActivity?: { profile: string } } };
        };
        if (state.reports === 'silent') throw new Error('no answer');
        if (tag === 'server.updateSettings') {
          state.changes.push(payload.patch);
          if (state.reports !== 'no-setting' && !state.ignoresChange)
            state.reports = {
              profile: payload.patch!.backgroundActivity!.profile,
            };
        }
        return {
          _tag: 'Exit',
          requestId: id,
          exit: {
            _tag: 'Success',
            value:
              state.reports === 'no-setting'
                ? { favorites: [] }
                : {
                    favorites: [],
                    backgroundActivity: {
                      schemaVersion: 1,
                      profile: state.reports.profile,
                      overrides: {},
                    },
                  },
          },
        };
      },
    },
  };
}

Given(
  'the T3 on this machine reports the background activity profile {string}',
  (world, profile: string) => {
    server(world).reports = { profile };
  }
);
Given(
  'the T3 on this machine reports no background activity setting',
  (world) => {
    server(world).reports = 'no-setting';
  }
);
Given('the T3 on this machine does not answer', (world) => {
  server(world).reports = 'silent';
});
Given('the T3 on this machine ignores the change', (world) => {
  server(world).ignoresChange = true;
});

const hold = async (
  world: IdeWorld,
  profile: string,
  apply: boolean,
  times = 1
) => {
  for (let run = 0; run < times; run++)
    world.checks = await backgroundActivityChecks(
      profile as BackgroundProfile,
      { run: world.run, apply },
      options(world)
    );
};

When(
  'converge holds this machine to {string}',
  async (world, profile: string) => hold(world, profile, true)
);
When(
  'converge holds this machine to {string} twice',
  async (world, profile: string) => hold(world, profile, true, 2)
);
When(
  'the profile {string} is measured without applying it',
  async (world, profile: string) => hold(world, profile, false)
);

Then('T3 was asked for no change', (world) => {
  expect(server(world).changes).toEqual([]);
});
Then('T3 was asked for {int} change', (world, count: number) => {
  expect(server(world).changes).toHaveLength(count);
});
Then('T3 was asked for this change only:', (world, raw: string) => {
  expect(server(world).changes).toEqual([JSON.parse(raw)]);
});
Then(
  'the session that made it could change settings and nothing else but read',
  (world) => {
    const sessions = server(world).scopes.map((scopes) =>
      scopes.slice().sort()
    );
    expect(sessions).toContainEqual(['orchestration:read', 'settings:write']);
    // The measurements read only.
    expect(sessions.filter((scopes) => scopes.length === 1)).toEqual([
      ['orchestration:read'],
      ['orchestration:read'],
    ]);
  }
);

// ── Declaring it ─────────────────────────────────────────────────────────

const declare = (world: IdeWorld, raw: string): void => {
  definition(world)['t3'] = JSON.parse(raw);
};

Given('the fleet declares these T3 settings:', (world, raw: string) => {
  declare(world, raw);
});
Given(
  'the worker {string} declares the background activity profile {string}',
  (world, id: string, profile: string) => {
    const workers = definition(world)['workers'] as { id: string }[];
    Object.assign(
      workers.find((worker) => worker.id === id)!,
      {
        backgroundActivity: profile,
      }
    );
  }
);
When(
  'the declared background activity profile of {string} is read',
  (world, id: string) => {
    declared.set(
      world,
      declaredProfile(parseDefinition(definition(world)), id)
    );
  }
);
When(
  'the fleet configuration is read with these T3 settings:',
  (world, raw: string) => {
    declare(world, raw);
    try {
      parseDefinition(definition(world));
    } catch (error) {
      world.refusal = error;
    }
  }
);
Then('the declared profile is {word}', (world, profile: string) => {
  expect(declared.get(world)).toBe(profile as BackgroundProfile);
});
Then('no profile is declared', (world) => {
  expect(declared.get(world)).toBeUndefined();
});
Then(
  'the fleet configuration is refused with {string}',
  (world, text: string) => {
    expect(String((world.refusal as Error | undefined)?.message)).toContain(
      text
    );
  }
);
