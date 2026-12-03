import { expect } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { projectConfig, useProjectConfig } from '../../../src/cli/project';
import { resolveSettings } from '../../../src/cli/settings';
import {
  commitDate,
  decodeRelease,
  packageInfo,
  RELEASE_ENV,
  releaseIdentity,
  type PackageInfo,
  type ReleaseIdentity,
} from '../../../src/package-info';
import type { DataTable } from '../../support/gherkin';
import {
  ROOT,
  fleetSync,
  nested,
  setEnv,
  temporary,
  type FleetSyncWorld,
} from '../support/world';

const { Given, When, Then } = fleetSync;

/** A project of someone's own, and a package installed somewhere. */
interface Project {
  root: string;
  env: NodeJS.ProcessEnv;
  found: string | null | undefined;
  workspace: string | undefined;
  package: string | undefined;
  info: PackageInfo | undefined;
  observedRoot: string | undefined;
  revision: string | undefined;
  date: string | null | undefined;
  release: ReleaseIdentity | null | undefined;
}
const projects = new WeakMap<FleetSyncWorld, Project>();

function project(world: FleetSyncWorld): Project {
  let found = projects.get(world);
  if (!found) {
    found = {
      root: temporary(world, 'fleet-project-'),
      env: {},
      revision: undefined,
      date: undefined,
      release: undefined,
      found: undefined,
      workspace: undefined,
      package: undefined,
      info: undefined,
      observedRoot: undefined,
    };
    projects.set(world, found);
  }
  return found;
}

Given('a project with the directory {string}', (world, directory: string) => {
  mkdirSync(join(project(world).root, directory), { recursive: true });
});

Given("the project's {string} holds:", (world, path: string, text: string) => {
  const file = join(project(world).root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
});

Given('an environment that names nothing', (world) => {
  project(world).env = {};
});

Given(
  'an environment that names {string} as HOMELAB_CONFIG',
  (world, path: string) => {
    project(world).env = { HOMELAB_CONFIG: path };
  }
);

When(
  'the fleet configuration is looked for from {string}',
  (world, directory: string) => {
    const { root } = project(world);
    project(world).found = projectConfig(resolve(root, directory));
  }
);

When('homelab is run in {string}', (world, directory: string) => {
  const { root, env } = project(world);
  project(world).found = useProjectConfig(env, join(root, directory));
});

When(
  'the settings are resolved in {string}',
  async (world, directory: string) => {
    const { root, env } = project(world);
    project(world).workspace = (
      await resolveSettings({}, join(root, directory), env)
    ).workspace;
  }
);

Then('no fleet configuration is found', (world) => {
  expect(project(world).found).toBeNull();
});

Then(
  /^(?:the fleet configuration found is|homelab uses) the project's "([^"]*)"$/,
  (world, path: string) => {
    expect(project(world).found).toBe(join(project(world).root, path));
  }
);

Then('homelab uses no project configuration', (world) => {
  expect(project(world).found).toBeNull();
});

Then(
  "the environment names the project's {string} as HOMELAB_CONFIG",
  (world, path: string) => {
    const { root, env } = project(world);
    expect(env['HOMELAB_CONFIG']).toBe(join(root, path));
  }
);

Then('the environment still names nothing', (world) => {
  expect(project(world).env).toEqual({});
});

Then('the workspace is the project', (world) => {
  expect(project(world).workspace).toBe(project(world).root);
});

// ── What a package says about itself ─────────────────────────────────────

Given('a package whose manifest is:', (world, manifest: string) => {
  const root = temporary(world, 'fleet-package-');
  writeFileSync(join(root, 'package.json'), manifest);
  project(world).package = root;
});

When('the package says what it is', (world) => {
  project(world).info = packageInfo(project(world).package!);
});

When('this checkout says what it is', (world) => {
  project(world).info = packageInfo();
});

Then('it says at least:', (world, table: DataTable) => {
  expect(project(world).info).toMatchObject(nested(table));
});

Then('it says exactly:', (world, table: DataTable) => {
  expect(project(world).info).toEqual(nested(table) as unknown as PackageInfo);
});

Then('its issue tracker is {string}', (world, url: string) => {
  expect(project(world).info?.issues).toBe(url);
});

Then('it names no commit date', (world) => {
  expect(project(world).info?.committedAt).toBeNull();
});

Given(
  'the commit {string} was made on {string}',
  (world, revision: string, date: string) => {
    project(world).revision = revision;
    project(world).date = date;
  }
);

When('its commit date is read', (world) => {
  project(world).info = {
    name: '',
    version: '',
    revision: null,
    committedAt: commitDate(project(world).revision!),
    issues: null,
  };
});

When("the date of that checkout's own commit is read", (world) => {
  project(world).info = {
    name: '',
    version: '',
    revision: null,
    committedAt: commitDate(project(world).revision!, project(world).package),
    issues: null,
  };
});

Then('the commit date is {string}', (world, date: string) => {
  expect(project(world).info?.committedAt).toBe(date);
});

When('the release {string} is read', (world, told: string) => {
  project(world).release = decodeRelease(told);
});

Given(
  'a checkout made on {string} at release {string}',
  (world, date: string, version: string) => {
    const root = temporary(world, 'fleet-checkout-');
    const git = (args: string[]) => {
      const result = spawnSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: `${date}T00:00:00Z`,
          GIT_COMMITTER_DATE: `${date}T00:00:00Z`,
          GIT_AUTHOR_NAME: 'Dev',
          GIT_AUTHOR_EMAIL: 'dev@example.com',
          GIT_COMMITTER_NAME: 'Dev',
          GIT_COMMITTER_EMAIL: 'dev@example.com',
        },
      });
      if (result.status !== 0)
        throw new Error(result.stderr || `git ${args.join(' ')} failed.`);
      return result.stdout.trim();
    };
    git(['init', '-q']);
    writeFileSync(
      join(root, 'package.json'),
      `${JSON.stringify({ name: '@scope/homelab', version: '0.0.0-development' })}\n`
    );
    git(['add', 'package.json']);
    git(['commit', '-q', '-m', 'checkout']);
    if (version !== 'none') git(['tag', `v${version}`]);
    project(world).package = root;
    project(world).revision = git(['rev-parse', 'HEAD']);
  }
);

Given('the process was told {string}', (world, told: string) => {
  setEnv(world, RELEASE_ENV, told);
});

When('the release this process runs is read from that checkout', (world) => {
  project(world).release = releaseIdentity(project(world).package);
});

Then(
  "the release names version {string} committed on {string} at that checkout's own commit",
  (world, version: string, date: string) => {
    expect(project(world).release).toEqual({
      version,
      revision: project(world).revision ?? null,
      committedAt: date,
    });
  }
);

Then('the release is {word}', (world, release: string) => {
  expect(project(world).release).toEqual(
    JSON.parse(release) as ReleaseIdentity | null
  );
});

Then('it names no issue tracker', (world) => {
  expect(project(world).info?.issues).toBeNull();
});

Then('it names no revision', (world) => {
  expect(project(world).info?.revision).toBeNull();
});

// ── The probe on standard input ──────────────────────────────────────────

Given('an applied revision whose package is only in that revision', (world) => {
  const parent = temporary(world, 'fleet-revisions-');
  const revision = join(parent, 'revisions', 'applied');
  mkdirSync(revision, { recursive: true });
  writeFileSync(
    join(revision, 'package.json'),
    '{"name":"@crvouga/dev-fleet","version":"0.0.0"}\n'
  );
  project(world).package = revision;
});

When(
  'the account probe reads its package root from standard input in that revision',
  async (world) => {
    const revision = project(world).package!;
    const entry = join(revision, 'probe-entry.ts');
    writeFileSync(
      entry,
      `import { PACKAGE_ROOT } from ${JSON.stringify(join(ROOT, 'src/package-info.ts'))};\nconsole.log(PACKAGE_ROOT);\n`
    );
    const built = await Bun.build({
      entrypoints: [entry],
      target: 'node',
      minify: true,
    });
    const bundle = built.outputs[0];
    if (!built.success || !bundle) throw new Error('Cannot bundle the probe.');
    const ran = spawnSync('node', ['--input-type=module', '-'], {
      cwd: revision,
      input: await bundle.text(),
      encoding: 'utf8',
    });
    if (ran.status !== 0)
      throw new Error(ran.stderr || 'The probe on standard input failed.');
    project(world).observedRoot = ran.stdout.trim();
  }
);

Then('the package root is the revision', (world) => {
  expect(project(world).observedRoot).toBe(project(world).package);
});
