/**
 * Disposable Ubuntu VM verification from an immutable archive of committed HEAD.
 * Host prerequisites are checked before building or booting anything.
 */
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { hostFixtureProblem, vmContainerArguments } from './fixture';

const MODES = ['baseline', 'bootstrap'] as const;
type Mode = (typeof MODES)[number];
const root = resolve(import.meta.dir, '../../..');

function must(command: string[], capture = false): string {
  const result = spawnSync(command[0]!, command.slice(1), {
    cwd: root,
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf8',
  });
  if (result.status !== 0)
    throw new Error(
      `VM setup or verification failed: ${command.slice(0, 3).join(' ')}.`
    );
  return capture ? result.stdout : '';
}

function hostReady(): void {
  const config = Bun.TOML.parse(
    readFileSync(join(root, 'mise.toml'), 'utf8')
  ) as { tools: Record<string, string> };
  const tools = config['tools'] as Record<string, string>;
  const answers = (command: string[]) =>
    spawnSync(command[0]!, command.slice(1), {
      cwd: root,
      stdio: 'ignore',
      timeout: 30_000,
    }).status === 0;
  let kvm = true;
  try {
    accessSync('/dev/kvm', constants.R_OK | constants.W_OK);
  } catch {
    kvm = false;
  }
  const problem = hostFixtureProblem({
    platform: process.platform,
    architecture: process.arch,
    bun: Bun.version,
    pinnedBun: tools['bun']!,
    docker: answers(['docker', 'info']),
    git: answers(['git', '--version']),
    kvm,
  });
  if (problem) throw new Error(problem);
}

export function run(mode: Mode): number {
  hostReady();
  const revision = must(['git', 'rev-parse', 'HEAD'], true).trim();
  // Both the guest source and compiled observer must describe this commit.
  must(['git', 'diff', '--quiet', 'HEAD']);
  // Evidence must survive the worker's disposable-cache garbage collection.
  const cache = join(homedir(), 'homelab-vm-evidence');
  mkdirSync(cache, { recursive: true });
  const directory = mkdtempSync(join(cache, `fleet-vm-${mode}.`));
  for (const part of ['vm', 'source', 'verification', 'workspace'])
    mkdirSync(join(directory, part));
  const workspace = join(directory, 'workspace');
  console.log(`VM evidence: ${directory}; source: ${revision}`);
  const archive = join(directory, 'source', 'workspace.tar');
  must(['git', 'archive', '--format=tar', '--output', archive, revision]);
  must(['tar', '-xf', archive, '-C', workspace]);

  if (mode === 'bootstrap') {
    const source = join(directory, 'source');
    writeFileSync(join(source, 'revision'), revision + '\n');
    must(['git', 'bundle', 'create', join(source, 'source.bundle'), 'HEAD']);
    writeFileSync(
      join(source, 'bootstrap.sh'),
      must(
        ['git', 'show', `${revision}:bootstrap/fleet-remote-bootstrap.sh`],
        true
      )
    );
  }
  must([
    'bun',
    'build',
    `ansible/ubuntu/tests/${mode === 'bootstrap' ? 'bootstrap-check' : 'runtime-check'}.ts`,
    '--compile',
    '--outfile',
    join(
      directory,
      'verification',
      mode === 'bootstrap' ? 'bootstrap' : 'verify'
    ),
  ]);
  must(['git', 'diff', '--quiet', revision]);
  if (must(['git', 'rev-parse', 'HEAD'], true).trim() !== revision)
    throw new Error(
      'The checkout changed during VM setup. Commit the fixture, then start a fresh run.'
    );

  const tag = `personal-fleet-test-tools:${basename(directory)}`;
  try {
    const imageId = buildVmImage(
      join(workspace, 'ansible/ubuntu/tests'),
      tag,
      must
    );
    writeFileSync(join(directory, 'image-id'), imageId + '\n');
    return runVmContainer(mode, revision, directory, workspace, imageId);
  } finally {
    spawnSync('docker', ['image', 'rm', tag], { cwd: root, stdio: 'ignore' });
  }
}

export function buildVmImage(
  context: string,
  tag: string,
  command: typeof must
): string {
  command(['docker', 'build', '-t', tag, context]);
  // BuildKit's export digest can differ from the ID in Docker's local store.
  const imageId = command(
    ['docker', 'image', 'inspect', '--format={{.Id}}', tag],
    true
  ).trim();
  if (!/^sha256:[a-f0-9]{64}$/.test(imageId))
    throw new Error('Docker did not report an immutable VM tooling image.');
  return imageId;
}

function runVmContainer(
  mode: Mode,
  revision: string,
  directory: string,
  workspace: string,
  imageId: string
): number {
  writeFileSync(
    join(directory, 'vm', 'setup.json'),
    JSON.stringify({
      revision,
      mode,
      bun: Bun.version,
      image: imageId,
      source: 'archive of committed HEAD',
    }) + '\n'
  );
  const container = must(
    [
      'docker',
      ...vmContainerArguments({
        workspace,
        artifacts: join(directory, 'vm'),
        verification: join(directory, 'verification'),
        image: imageId,
        mode,
        ...(mode === 'bootstrap'
          ? { bootstrap: join(directory, 'source') }
          : {}),
        desktop:
          process.env['FLEET_TEST_DESKTOP'] === '1' && mode === 'baseline',
        ...(mode === 'baseline' && Number(process.env['FLEET_SOAK_SECONDS']) > 0
          ? { soakSeconds: Number(process.env['FLEET_SOAK_SECONDS']) }
          : {}),
      }),
    ],
    true
  ).trim();
  try {
    // The created VM container holds the exact image while the setup tests run,
    // so concurrent image pruning cannot replace or remove its tooling.
    must([
      'docker',
      'run',
      '--rm',
      '--entrypoint',
      'python3',
      '-v',
      `${workspace}:/workspace:ro`,
      imageId,
      '-B',
      '-m',
      'unittest',
      'discover',
      '-s',
      '/workspace/ansible/ubuntu/tests',
      '-p',
      'test_*.py',
    ]);
    console.log(
      'Host and fixture setup checks passed; starting the disposable VM.'
    );
    spawnSync('docker', ['start', '--attach', container], {
      cwd: root,
      stdio: 'inherit',
    });
    const state = must(
      [
        'docker',
        'inspect',
        '--format={{.State.Status}}/{{.State.ExitCode}}',
        container,
      ],
      true
    ).trim();
    const ended = /^exited\/(\d+)$/.exec(state);
    if (!ended)
      throw new Error(
        'The VM container did not finish; no verification result is available.'
      );
    return Number(ended[1]);
  } finally {
    must(['docker', 'rm', '--force', container]);
  }
}

if (import.meta.main) {
  const mode = process.argv[2] as Mode;
  if (!MODES.includes(mode)) {
    console.error(
      `Usage: bun ansible/ubuntu/tests/run-vm.ts ${MODES.join('|')}`
    );
    process.exit(2);
  }
  process.exit(run(mode));
}
