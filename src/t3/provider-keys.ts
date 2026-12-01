import { dirname, join } from 'node:path';
import { FleetUsageError } from '../errors';
import { PACKAGE_ROOT } from '../package-info';
import { runAnsible } from '../platform/ansible';
import { runCommand } from '../runner';
import type { Change } from './plan';

/** Authored: a provider check may repeat it. It names no path and no secret. */
export const PROVIDER_KEYS_UNRECONCILED =
  'Could not reconcile the local T3 provider credentials.';

// T3 encodes each segment of its provider-config secret name independently.
function slot(id: string) {
  return (
    'provider-config-' +
    [id, 'antigravity', 'apiKey']
      .map((value) => Buffer.from(value).toString('base64url'))
      .join('-') +
    '.bin'
  );
}

/** T3 no longer offers Antigravity (its Google account is not routed through
 * the proxy), so this only forgets the credential slot of every Antigravity
 * instance a reconcile removes; it never installs one.
 */
export async function reconcileProviderKeys(
  settings: string,
  _instances: Record<string, unknown>,
  changes: Change[]
) {
  const retired = changes
    .filter(
      (c) => c.action === 'delete' && c.id.startsWith('personal_antigravity_')
    )
    .map((c) => slot(c.id));
  if (!retired.length) return;
  const result = await runAnsible(runCommand, 'provider-keys.yml', {
    cwd: join(PACKAGE_ROOT, 'ansible/t3'),
    input: JSON.stringify({
      t3_keys_dir: join(dirname(settings), 'secrets'),
      t3_retired_keys: retired,
    }),
  });
  if (!result.ok) throw new FleetUsageError(PROVIDER_KEYS_UNRECONCILED);
}
