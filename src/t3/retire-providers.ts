import { rm } from 'node:fs/promises';
import { object, read, write } from './files';
import type { Check } from '../types';

/** Earlier releases wrote provider instances into T3's settings that ran a
 * launcher of the fleet, and recorded their ids in `personal-managed.json`.
 * The launchers are gone and T3 manages its own providers, so those
 * instances are removed once, and the record with them. An instance the
 * record does not name is never touched. Once no machine holds a record the
 * step can be deleted.
 */
export async function retireManagedProviders(
  home: string,
  apply: boolean
): Promise<Check> {
  const settingsPath = `${home}/userdata/settings.json`;
  const recordPath = `${home}/userdata/personal-managed.json`;
  try {
    const record = await read(recordPath);
    if (record === null) return pass();
    const owned = object(record)['instances'];
    const ids = Array.isArray(owned)
      ? owned.filter((id): id is string => typeof id === 'string')
      : [];
    if (!apply) return pending();
    const raw = await read(settingsPath);
    const settings = object(raw);
    const kept = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(
            Object.entries(value).filter(([id]) => !ids.includes(id))
          )
        : undefined;
    const instances = kept(settings['providerInstances']);
    const preferences = kept(settings['providerModelPreferences']);
    if (raw !== null)
      await write(
        settingsPath,
        JSON.stringify(
          {
            ...settings,
            ...(instances ? { providerInstances: instances } : {}),
            ...(preferences ? { providerModelPreferences: preferences } : {}),
          },
          null,
          2
        ) + '\n'
      );
    await rm(recordPath, { force: true });
    await rm(`${recordPath}.backup`, { force: true });
    return pass();
  } catch {
    return {
      id: 't3:legacy-providers',
      status: 'fail',
      summary: 'T3_LEGACY_PROVIDERS_UNREADABLE',
      remedy: {
        action:
          'Remove the provider instances the fleet once added from ~/.t3/userdata/settings.json by hand, then delete ~/.t3/userdata/personal-managed.json. Do not share the file.',
      },
    };
  }
}

const pass = (): Check => ({
  id: 't3:legacy-providers',
  status: 'pass',
  summary:
    'T3 holds no provider instance an earlier release of the fleet added.',
});

const pending = (): Check => ({
  id: 't3:legacy-providers',
  status: 'warn',
  summary: 'T3_LEGACY_PROVIDERS_PENDING',
  remedy: {
    action:
      'Run homelab converge: it removes the provider instances an earlier release added, which run launchers that no longer exist.',
  },
});
