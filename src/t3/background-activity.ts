import { record } from '../config';
import type { FleetDefinition } from '../definition';
import type { BackgroundProfile } from '../ide/definition';
import type { Check, Runner } from '../types';
import { localRpc, missingT3Cli, type T3Transport } from './local-rpc';

/** How much T3 does in the background (git fetches, provider health checks,
 * power monitoring) is the profile of its own server settings. A person may
 * set it in T3, an upgrade of T3 may reset it, and a machine enrolled later
 * starts at T3's default, so a fleet that wants one declares it
 * (`t3.backgroundActivity` in fleet.json) and homelab holds each machine to
 * it. It is read and set through T3's own settings interface: the
 * `server.getSettings` and `server.updateSettings` calls the T3 Settings
 * screen uses, on the loopback server of the machine, with a session issued
 * for the one call. T3's settings file is never edited, and a patch names
 * the profile only, so every other preference and every running thread is
 * left alone.
 */
const id = 't3:background-activity';

const SESSION = ['--ttl', '2m', '--label', 'homelab background activity'];
const READ_SCOPE = ['--scope', 'orchestration:read'];
const WRITE_SCOPE = ['--scope', 'settings:write'];
const PROFILE = /^[a-z][a-z-]{0,20}$/;

/** The profile the fleet declares for the machine `id`: its own, else the one
 * for its kind. Undefined when nothing is declared: the machine keeps what it
 * has. */
export function declaredProfile(
  definition: Pick<FleetDefinition, 'manager' | 'workers' | 't3'>,
  id: string
): BackgroundProfile | undefined {
  const declared = definition.t3?.backgroundActivity;
  if (id === definition.manager.id) return declared?.manager;
  return (
    definition.workers.find((worker) => worker.id === id)?.backgroundActivity ??
    declared?.workers
  );
}

export interface BackgroundActivityOptions {
  home?: string;
  transport?: T3Transport;
  read?: (path: string) => Promise<string>;
}

type Reading =
  /** The profile the server reports, `custom` for a person's own mix. */
  | { profile: string }
  /** The server answers without a background activity setting. */
  | { unsupported: true }
  /** No answer from the server on this machine, or none that is usable. */
  | { unreadable: true };

/** The value of a successful call, or why there is none. */
function successOf(
  reply: unknown
): Record<string, unknown> | 'unsupported' | null {
  if (reply === missingT3Cli || !record(reply) || reply['_tag'] !== 'Exit')
    return null;
  const exit = reply['exit'];
  if (!record(exit)) return null;
  if (exit['_tag'] === 'Success' && record(exit['value'])) return exit['value'];
  // An older server does not know the setting and refuses a patch naming it.
  return exit['_tag'] === 'Failure' ? 'unsupported' : null;
}

async function reading(
  run: Runner,
  options: BackgroundActivityOptions
): Promise<Reading> {
  const value = successOf(
    await localRpc(
      run,
      { tag: 'server.getSettings', payload: {} },
      [...SESSION, ...READ_SCOPE],
      options
    )
  );
  if (value === null || value === 'unsupported') return { unreadable: true };
  const setting = value['backgroundActivity'];
  if (!record(setting) || typeof setting['profile'] !== 'string')
    return { unsupported: true };
  return PROFILE.test(setting['profile'])
    ? { profile: setting['profile'] }
    : { unreadable: true };
}

function failure(summary: string, action: string): Check {
  return { id, status: 'fail', summary, remedy: { action } };
}

/** Holds this machine's T3 to the profile the fleet declares. With nothing
 * declared it reports nothing and changes nothing. Without `apply` it only
 * measures: converge --dry-run and check report the drift and change
 * nothing. With `apply` it sets the profile only when it differs, so a run
 * on a machine that already has it makes no call that writes.
 */
export async function backgroundActivityChecks(
  desired: BackgroundProfile | undefined,
  context: { run: Runner; apply: boolean },
  options: BackgroundActivityOptions = {}
): Promise<Check[]> {
  if (desired === undefined) return [];
  const before = await reading(context.run, options);
  if ('unreadable' in before)
    return [
      failure(
        'T3_BACKGROUND_ACTIVITY_UNREADABLE',
        'The T3 server on this machine did not answer its settings. Check that T3 runs (t3:service), then rerun converge or check.'
      ),
    ];
  if ('unsupported' in before)
    return [
      failure(
        'T3_BACKGROUND_ACTIVITY_UNSUPPORTED',
        'The T3 this machine runs has no background activity profile. Update the T3 pin and converge, or remove t3.backgroundActivity for this machine from fleet.json.'
      ),
    ];
  if (before.profile === desired)
    return [
      {
        id,
        status: 'pass',
        summary: `T3 background activity is ${desired}.`,
      },
    ];
  const drift = failure(
    'T3_BACKGROUND_ACTIVITY_DRIFT',
    `T3 background activity is ${before.profile}; fleet.json declares ${desired}. Run converge to set it; running threads and other T3 preferences are not touched.`
  );
  if (!context.apply) return [drift];
  const changed = successOf(
    await localRpc(
      context.run,
      {
        tag: 'server.updateSettings',
        payload: {
          patch: { backgroundActivity: { schemaVersion: 1, profile: desired } },
        },
      },
      [...SESSION, ...READ_SCOPE, ...WRITE_SCOPE],
      options
    )
  );
  const after = await reading(context.run, options);
  return 'profile' in after && after.profile === desired && changed !== null
    ? [
        {
          id,
          status: 'pass',
          summary: `T3 background activity set to ${desired} (was ${before.profile}).`,
        },
      ]
    : [
        failure(
          'T3_BACKGROUND_ACTIVITY_NOT_APPLIED',
          `T3 did not take the ${desired} profile (it reports ${'profile' in after ? after.profile : 'nothing'}). Check the T3 version with t3:version and rerun converge.`
        ),
      ];
}
