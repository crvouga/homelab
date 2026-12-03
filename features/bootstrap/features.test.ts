import { existsSync } from 'node:fs';
import { ansibleAvailable } from '../support/ansible';
import { runFeatures } from '../support/gherkin';
import { BootstrapWorld, bootstrap } from './steps';
import { pwsh } from './steps/windows';

// What a tagged scenario needs and this machine may not have.
const missing: Record<string, boolean> = {
  '@ansible': !ansibleAvailable,
  '@linux': process.platform !== 'linux',
  '@systemd': !process.env['HOMELAB_TEST_SYSTEMD'],
  '@bash': !existsSync('/bin/bash'),
  '@zsh': !existsSync('/bin/zsh'),
  // Skipped where no PowerShell is on PATH, unless HOMELAB_TEST_PWSH=required
  // (CI), where a missing one fails the scenarios instead.
  '@pwsh': pwsh() === null && process.env['HOMELAB_TEST_PWSH'] !== 'required',
  // pnpm comes from mise.toml; CI installs it and sets
  // HOMELAB_TEST_PNPM=required, where a missing one fails the scenarios.
  '@pnpm':
    Bun.which('pnpm') === null &&
    process.env['HOMELAB_TEST_PNPM'] !== 'required',
};

runFeatures({
  directory: import.meta.dir,
  steps: bootstrap,
  world: () => new BootstrapWorld(),
  skip: (tags) => tags.some((tag) => missing[tag]),
});
