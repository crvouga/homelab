import { readFile, lstat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { FleetUsageError } from '../errors';
import { record } from '../config';
import { parseSelection, type RevisionSelection } from '../revision-selection';

export interface Enrollment {
  version: 1;
  id: string;
  approvedRevision: string;
  /** What selected the approved revision, and when it became the approved
   * one. A run that approves the same revision again leaves it as it is.
   * Fleet states written before this was recorded have none.
   */
  selectedBy?: RevisionSelection & { at: string };
  appliedRevision?: string;
  previousRevision?: string;
  /** The revision each worker last converged to, by fleet id. A worker
   * keeps its progress when the fleet as a whole is not ready.
   */
  workers?: Record<string, string>;
  /** Tombstones: when each retired worker left the fleet, by fleet id. */
  retired?: Record<string, string>;
}

export const isRevision = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

/** The manager's enrollment from the file that held it before it moved into
 * the fleet state (src/state/enrollment.ts). Nothing writes this file now.
 */
export async function readEnrollment(root: string): Promise<Enrollment | null> {
  try {
    const path = join(root, 'enrollment.json');
    const info = await lstat(path);
    if (!info.isFile() || info.size > 4096) throw new Error();
    const enrollment = parseEnrollment(
      JSON.parse(await readFile(path, 'utf8'))
    );
    if (!enrollment) throw new Error();
    return enrollment;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new FleetUsageError(
      'Invalid enrollment state. Restore the private enrollment.json backup; do not enroll a replacement using another machine’s identity.'
    );
  }
}

export async function ensurePrivateRoot(root: string): Promise<void> {
  for (let path = root; dirname(path) !== path; path = dirname(path)) {
    try {
      if ((await lstat(path)).isSymbolicLink())
        throw new FleetUsageError(
          'Fleet state paths cannot contain symbolic links.'
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

const idField = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const revisionField = z.string().regex(/^[a-f0-9]{40}$/);
const isoTimeField = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)));

const EnrollmentSchema = z.looseObject({
  version: z.literal(1),
  id: idField,
  approvedRevision: revisionField,
  appliedRevision: revisionField.optional(),
  previousRevision: revisionField.optional(),
  workers: z.record(idField, revisionField).optional(),
  retired: z.record(idField, isoTimeField).optional(),
});

/** What selected the approved revision, or nothing when the record does not
 * say so in words this version knows: it only describes the past, so an
 * unreadable one never makes the enrollment invalid.
 */
function selectedBy(value: unknown): Pick<Enrollment, 'selectedBy'> {
  const selection = parseSelection(value);
  const at = record(value) ? value['at'] : undefined;
  return selection && typeof at === 'string' && !Number.isNaN(Date.parse(at))
    ? { selectedBy: { ...selection, at } }
    : {};
}

/** A valid enrollment record, or null. */
export function parseEnrollment(data: unknown): Enrollment | null {
  const parsed = EnrollmentSchema.safeParse(data);
  if (!parsed.success) return null;
  const { selectedBy: stored, ...rest } = parsed.data;
  return { ...(rest as unknown as Enrollment), ...selectedBy(stored) };
}
