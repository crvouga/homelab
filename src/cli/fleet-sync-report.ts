import { join } from 'node:path';
import { atomicWriteFile } from '../pull/atomic-write';

/** Saves the full JSON report of the latest run (0600, manager-private) so an
 * agent can debug without rerunning. Reports carry codes and remedies only,
 * never secret values. Returns null when it cannot be written.
 */
export async function saveReport(
  root: string,
  data: unknown
): Promise<string | null> {
  try {
    const path = join(root, 'reports', 'last-sync.json');
    await atomicWriteFile(path, `${JSON.stringify(data, null, 2)}\n`);
    return path;
  } catch {
    return null;
  }
}
