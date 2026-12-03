import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { ansibleCommand } from '../../src/platform/ansible';
import { runCommand } from '../../src/runner';
import type { Runner } from '../../src/types';

const checkout = resolve(import.meta.dir, '../..');

/** Scenarios tagged @ansible run a real play with the Ansible the manager
 * runs (the locked project in ansible/). They are skipped where uv is
 * missing, except where HOMELAB_TEST_ANSIBLE=required (CI), where a missing
 * uv fails them instead.
 */
export const ansibleAvailable =
  process.env['HOMELAB_TEST_ANSIBLE'] === 'required' ||
  spawnSync('uv', ['--version'], { stdio: 'ignore' }).status === 0;

/** The locked Ansible on any platform (a worker's pinned ansible-playbook
 * package is not on a test machine), with its state kept in `scratch`.
 */
export function lockedRunner(scratch: string): Runner {
  return (command, commandOptions) => {
    const playbook = command.indexOf('ansible-playbook');
    return runCommand(
      [...ansibleCommand('darwin', checkout), ...command.slice(playbook + 1)],
      {
        ...commandOptions,
        env: {
          ...commandOptions?.env,
          ANSIBLE_HOME: join(scratch, 'ansible'),
          ANSIBLE_LOCAL_TEMP: join(scratch, 'tmp'),
          ANSIBLE_NOCOLOR: '1',
        },
      }
    );
  };
}
