import { z } from 'zod';
import { FleetUsageError } from '../errors';

/** The IDEs homelab supports. The support matrix in the README lists the
 * same; enabling one on the fleet is `ides` in fleet.json, not new code.
 */
export const SUPPORTED_IDES = ['t3', 'super', 'orca', 'paradev'] as const;
export type IdeId = (typeof SUPPORTED_IDES)[number];

/** What `t3` in fleet.json declares for every machine's T3. */
export interface T3Definition {
  /** Allow first pairing during sync; absent asks on an interactive terminal. */
  pairOnEnrollment?: boolean;
  meshAccess?: 'full-access';
  /** The T3 background activity profile each kind of machine is held to;
   * a machine not covered keeps what it has (src/t3/background-activity.ts). */
  backgroundActivity?: BackgroundActivityDeclaration;
}

/** The presets T3 offers for how much its server does in the background.
 * `custom` is a person's own combination and is never declared. */
export const BACKGROUND_PROFILES = [
  'balanced',
  'performance',
  'battery-saver',
] as const;
export type BackgroundProfile = (typeof BACKGROUND_PROFILES)[number];
export interface BackgroundActivityDeclaration {
  manager?: BackgroundProfile;
  /** Every worker, unless the worker names its own. */
  workers?: BackgroundProfile;
}
const PROFILE = z.enum(BACKGROUND_PROFILES, {
  error: `a background activity profile is one of ${BACKGROUND_PROFILES.join(', ')}.`,
});

function invalid(detail: string): never {
  throw new FleetUsageError(`Invalid fleet.json: ${detail}`);
}

/** The IDEs a fleet runs: those it names, or T3 alone. */
export const idesOf = (definition: { ides?: readonly IdeId[] }): IdeId[] => [
  ...(definition.ides ?? ['t3']),
];

const IdesSchema = z
  .array(z.enum(SUPPORTED_IDES))
  .min(1)
  .refine((ids) => new Set(ids).size === ids.length);

const T3Schema = z.strictObject(
  {
    pairOnEnrollment: z
      .boolean({ error: 't3.pairOnEnrollment must be a boolean.' })
      .optional(),
    meshAccess: z
      .literal('full-access', { error: 't3.meshAccess must be full-access.' })
      .optional(),
    backgroundActivity: z
      .strictObject(
        { manager: PROFILE.optional(), workers: PROFILE.optional() },
        {
          error:
            't3.backgroundActivity holds only manager and workers, each a profile.',
        }
      )
      .optional(),
  },
  {
    error: 't3 holds only pairOnEnrollment, meshAccess and backgroundActivity.',
  }
);

export function parseIdes(value: unknown): IdeId[] {
  const parsed = IdesSchema.safeParse(value);
  if (!parsed.success)
    invalid(`ides lists each of ${SUPPORTED_IDES.join(', ')} at most once.`);
  return parsed.data;
}

export function parseT3(value: unknown): T3Definition {
  const parsed = T3Schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid(
      issue?.code === 'unrecognized_keys'
        ? 't3 holds only pairOnEnrollment, meshAccess and backgroundActivity.'
        : (issue?.message ??
            't3 holds only pairOnEnrollment, meshAccess and backgroundActivity.')
    );
  }
  const { pairOnEnrollment, meshAccess, backgroundActivity } = parsed.data;
  return {
    ...(meshAccess !== undefined ? { meshAccess } : {}),
    ...(backgroundActivity !== undefined
      ? {
          backgroundActivity: {
            ...(backgroundActivity.manager !== undefined
              ? { manager: backgroundActivity.manager }
              : {}),
            ...(backgroundActivity.workers !== undefined
              ? { workers: backgroundActivity.workers }
              : {}),
          },
        }
      : {}),
    ...(pairOnEnrollment !== undefined ? { pairOnEnrollment } : {}),
  };
}
