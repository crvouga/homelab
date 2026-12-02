import { FleetUsageError } from '../errors';
import { record } from '../config';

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
}

function invalid(detail: string): never {
  throw new FleetUsageError(`Invalid fleet.json: ${detail}`);
}

/** The IDEs a fleet runs: those it names, or T3 alone. */
export const idesOf = (definition: { ides?: readonly IdeId[] }): IdeId[] => [
  ...(definition.ides ?? ['t3']),
];

export function parseIdes(value: unknown): IdeId[] {
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    new Set(value).size !== value.length ||
    value.some((id) => !SUPPORTED_IDES.includes(id as IdeId))
  )
    invalid(`ides lists each of ${SUPPORTED_IDES.join(', ')} at most once.`);
  return value as IdeId[];
}

function meshPolicy(value: unknown): T3Definition {
  if (value === undefined) return {};
  if (value !== 'full-access') invalid('t3.meshAccess must be full-access.');
  return { meshAccess: value };
}

export function parseT3(value: unknown): T3Definition {
  if (
    !record(value) ||
    Object.keys(value).some(
      (key) => !['pairOnEnrollment', 'meshAccess'].includes(key)
    )
  )
    invalid('t3 holds only pairOnEnrollment and meshAccess.');
  const result = meshPolicy(value['meshAccess']);
  if (value['pairOnEnrollment'] !== undefined) {
    if (typeof value['pairOnEnrollment'] !== 'boolean')
      invalid('t3.pairOnEnrollment must be a boolean.');
    result.pairOnEnrollment = value['pairOnEnrollment'];
  }
  return result;
}
