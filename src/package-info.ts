import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where this code's own files live: the published package, or a checkout.
 *
 * This file lives in `src/`, so the package is its parent. The worker probe
 * is that code bundled into one script and executed from standard input
 * (`node --input-type=module -`) after the session changes into the applied
 * revision. The script has no path of its own: `import.meta.url` names
 * `[eval1]` or `[stdin]` inside the revision, and `..` is the directory
 * above the revision, which holds no package. The revision is the package.
 * A published install never takes that branch: its module URL already sits
 * inside the package, so the directory the command was started in is unused.
 */
export function packageRoot(
  moduleUrl = import.meta.url,
  cwd = process.cwd()
): string {
  const fromModule = fileURLToPath(new URL('..', moduleUrl));
  if (existsSync(join(fromModule, 'package.json'))) return fromModule;
  if (existsSync(join(cwd, 'package.json'))) return cwd;
  return fromModule;
}

export const PACKAGE_ROOT = packageRoot();

export interface PackageInfo {
  name: string;
  version: string;
  /** The commit this package was published from; null in a checkout. */
  revision: string | null;
  /** The calendar date of that commit, `YYYY-MM-DD`; null when unknown. */
  committedAt: string | null;
  /** Where a defect or a feature request is raised (`bugs` in the manifest). */
  issues: string | null;
}

/** A real calendar day, `YYYY-MM-DD`: `2026-13-01` is not one. */
function calendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function issueTracker(bugs: unknown): string | null {
  const url =
    typeof bugs === 'object' && bugs !== null
      ? (bugs as { url?: unknown }).url
      : bugs;
  return typeof url === 'string' && /^https:\/\/\S+$/.test(url) ? url : null;
}

/** What the running package says about itself. The release workflow stamps
 * the version, the commit (`gitHead`) and that commit's date
 * (`gitCommittedAt`) into the package it publishes, so an installed homelab
 * knows which revision every machine has to run and how old it is. A
 * checkout carries none of them: its revision is its own HEAD. The issue
 * tracker comes from the manifest too, so a fork sends its users to its own.
 */
export function packageInfo(root = PACKAGE_ROOT): PackageInfo {
  const manifest = JSON.parse(
    readFileSync(join(root, 'package.json'), 'utf8')
  ) as {
    name?: unknown;
    version?: unknown;
    gitHead?: unknown;
    gitCommittedAt?: unknown;
    bugs?: unknown;
  };
  const { gitHead, gitCommittedAt } = manifest;
  return {
    name: String(manifest.name),
    version: String(manifest.version),
    revision:
      typeof gitHead === 'string' && /^[a-f0-9]{40}$/.test(gitHead)
        ? gitHead
        : null,
    committedAt:
      typeof gitCommittedAt === 'string' && calendarDate(gitCommittedAt)
        ? gitCommittedAt
        : null,
    issues: issueTracker(manifest.bugs),
  };
}

/** The release a converge run names: the package's version, the commit it
 * runs from and that commit's date. The process that starts the run tells
 * the checkout it hands off to, because that checkout's own manifest stays
 * at the development version.
 */
export interface ReleaseIdentity {
  version: string;
  revision: string | null;
  committedAt: string | null;
}

/** `0.23.14:952dd2ba…:2026-12-01`. An empty commit or date is unknown. */
export function encodeRelease(release: ReleaseIdentity): string {
  return `${release.version}:${release.revision ?? ''}:${release.committedAt ?? ''}`;
}

const TOLD_RELEASE = /^([^:]+):([a-f0-9]{40})?:(\d{4}-\d{2}-\d{2})?$/;

/** What the process that started this run said it is, or null. */
export function decodeRelease(
  text: string | undefined
): ReleaseIdentity | null {
  const told = TOLD_RELEASE.exec(text ?? '');
  if (!told) return null;
  return {
    version: told[1]!,
    revision: told[2] ?? null,
    committedAt: told[3] ?? null,
  };
}

/** How a run tells the checkout it starts which release it is. */
export const RELEASE_ENV = 'HOMELAB_RELEASE';

/** The release this process runs: what it was told, else its own package.
 * A checkout's manifest stays at the development version and names no
 * commit, so the commit and its date come from Git, and the version is the
 * nearest tag that checkout can see. A hand-off that only knows the
 * development version has not told this process anything.
 */
export function releaseIdentity(cwd = PACKAGE_ROOT): ReleaseIdentity {
  const told = decodeRelease(process.env[RELEASE_ENV]);
  if (told?.revision) return told;
  const info = packageInfo(cwd);
  const revision = info.revision ?? headCommit(cwd);
  const version =
    info.version === DEVELOPMENT_VERSION
      ? (nearestRelease(cwd) ?? info.version)
      : info.version;
  return {
    version,
    revision,
    committedAt:
      info.committedAt ?? (revision ? commitDate(revision, cwd) : null),
  };
}

const DEVELOPMENT_VERSION = '0.0.0-development';

/** `HEAD` when this directory is a checkout of a commit, else null. */
function headCommit(cwd: string): string | null {
  const revision = git(cwd, ['rev-parse', 'HEAD']);
  return revision && /^[a-f0-9]{40}$/.test(revision) ? revision : null;
}

/** The version named by the nearest tag at or before `HEAD`, else null.
 * `v1.4.0` is `1.4.0`. A checkout fetched without tags has none.
 */
function nearestRelease(cwd: string): string | null {
  const tag = git(cwd, ['describe', '--tags', '--abbrev=0']);
  if (!tag) return null;
  const version = tag.startsWith('v') ? tag.slice(1) : tag;
  return /^\d+\.\d+\.\d+/.test(version) ? version : null;
}

function git(cwd: string, args: string[]): string | null {
  try {
    const text = execFileSync('git', args, {
      cwd,
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
    })
      .toString()
      .trim();
    return text || null;
  } catch {
    return null;
  }
}

/** `homelab 0.23.14 (952dd2ba7785, 2026-12-01)`. */
export function releaseLine(release: ReleaseIdentity): string {
  return `homelab ${release.version} (${(release.revision ?? 'unknown').slice(0, 12)}, ${release.committedAt ?? 'unknown'})`;
}

/** The calendar date of a commit this checkout can see, `YYYY-MM-DD`, or
 * null. A published package already carries the date; a checkout asks Git.
 */
export function commitDate(
  revision: string,
  cwd = PACKAGE_ROOT
): string | null {
  if (!/^[a-f0-9]{40}$/.test(revision)) return null;
  const date = git(cwd, ['log', '-1', '--format=%cs', revision]);
  return date && calendarDate(date) ? date : null;
}
