/** Opt-in disposable VM bootstrap acceptance; never invoked by unit tests. */
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { installedDefinition, loadDefinition } from '../../../src/definition';
import { bootstrapRemote } from '../../../src/remote-bootstrap';
import { runCommand } from '../../../src/runner';

const [artifacts, source] = process.argv.slice(2);
if (!artifacts || !source) throw new Error('Fixture directories required');
const revision = (await readFile(join(source, 'revision'), 'utf8')).trim();
const bundle = await readFile(join(source, 'source.bundle'));
const sshConfig = join(artifacts, 'bootstrap-ssh-config');
await writeFile(
  sshConfig,
  [
    'Host fixture-vm',
    '  HostName 127.0.0.1',
    '  Port 2222',
    '  User fleettest',
    '  IdentitiesOnly yes',
    '  IdentityFile ' + join(artifacts, 'client'),
    '  UserKnownHostsFile ' + join(artifacts, 'known_hosts'),
  ].join('\n') + '\n',
  { mode: 0o600 }
);
const config = loadDefinition('/workspace/examples/fleet.json');
if (!config.worker) throw new Error('Fixture needs declared worker policy.');
config.worker.features = { containers: true, session: 'headless' };
config.secrets = { provider: 'file' };
config.git = { name: 'Fixture', email: 'fixture@example.test', signing: 'ssh' };
const result = await bootstrapRemote(
  {
    id: config.workers[0]!.id,
    ssh: 'fixture-vm',
    workspace: '/unused',
    required: [],
  },
  {
    revision,
    digest: createHash('sha256').update(bundle).digest('hex'),
    bundle: bundle.toString('base64'),
    script: await readFile(join(source, 'bootstrap.sh'), 'utf8'),
    // The fleet configuration travels beside the code, as converge sends
    // it: the example fleet of the repository mounted at /workspace.
    config: installedDefinition(config),
  },
  (args, options) =>
    runCommand(
      args[0] === 'ssh' ? ['ssh', '-F', sshConfig, ...args.slice(1)] : args,
      options
    )
);
process.stdout.write(
  JSON.stringify({ revision, fixture: true, ...result }) + '\n'
);
// The fresh worker must run T3 without provider credentials. Private routing
// and GitHub authentication are outside this disposable fixture.
const required = ['ubuntu:baseline', 'git:configuration', 't3:service'];
process.exitCode = required.every((id) =>
  result.checks.some((check) => check.id === id && check.status === 'pass')
)
  ? 0
  : 1;
