/**
 * Prints the version the Release workflow should publish for `HEAD`, or
 * nothing when there is nothing to release (the reason goes to stderr).
 *
 * The newest `vX.Y.Z` tag is the last release. Without one, the newest
 * version on npm is: it was published by hand before the workflow tagged
 * anything, and npm may not have recorded its commit, so every commit up to
 * `HEAD` counts. Commits since the last release pick the bump, Conventional
 * Commits style:
 *
 *   `feat!:` / `BREAKING CHANGE:`  major (minor while the major is 0)
 *   `feat:`                         minor
 *   anything else                   patch
 *
 * A `HEAD` that already carries its release tag is released again when that
 * tag has no GitHub Release: a run that pushed the tag and then failed is
 * finished by any re-run of it, not only by re-running its failed jobs.
 *
 * Exits 1 when nothing can be released because publishing was never set up
 * (no tag and nothing on npm), so the Release workflow does not report a
 * skipped release as a success.
 *
 *   bun bootstrap/release-version.ts
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import semver from 'semver';

export interface Git {
  /** Run git and return stdout, or null when it exits non-zero. */
  (args: string[]): string | null;
}

export type Decision =
  | { release: true; version: string; previous: string }
  | { release: false; reason: string; setup?: true };

function releaseTag(tag: string): boolean {
  const version = semver.valid(tag);
  return (
    version !== null && tag === `v${version}` && !semver.prerelease(version)
  );
}
const BREAKING_SUBJECT = /^\w+(\([^)]*\))?!:/;
const BREAKING_FOOTER = /^BREAKING[ -]CHANGE:/m;
const FEATURE = /^feat(\([^)]*\))?:/;

export type Bump = 'major' | 'minor' | 'patch';

export function bumpFor(messages: string[]): Bump {
  let bump: Bump = 'patch';
  for (const message of messages) {
    const subject = message.split('\n', 1)[0]!.trim();
    if (BREAKING_SUBJECT.test(subject) || BREAKING_FOOTER.test(message))
      return 'major';
    if (FEATURE.test(subject)) bump = 'minor';
  }
  return bump;
}

export function bumpVersion(tag: string, bump: Bump): string {
  if (!releaseTag(tag)) throw new Error(`Not a release tag: ${tag}`);
  return semver.inc(
    tag,
    bump === 'major' && semver.major(tag) === 0 ? 'minor' : bump
  )!;
}

function releaseTags(listed: string | null): string[] {
  return (listed ?? '')
    .split('\n')
    .map((tag) => tag.trim())
    .filter(releaseTag);
}

export function latestTag(git: Git): string | null {
  return (
    releaseTags(git(['tag', '--list', 'v*', '--sort=-v:refname']))[0] ?? null
  );
}

/** The newest stable `X.Y.Z` of these npm versions, or null. */
export function newestPublished(versions: string[]): string | null {
  return semver.maxSatisfying(
    versions.filter((v) => releaseTag(`v${v}`)),
    '*'
  );
}

/** Whether the release tag has its GitHub Release. */
export type Finished = (tag: string) => boolean;

/**
 * `published` is the newest stable version on npm, or null when the package
 * is not there.
 */
export function decide(
  git: Git,
  published: string | null = null,
  finished: Finished = () => true
): Decision {
  const unfinished = releaseTags(
    git(['tag', '--list', 'v*', '--points-at', 'HEAD', '--sort=-v:refname'])
  ).find((tag) => !finished(tag));
  if (unfinished)
    return {
      release: true,
      version: unfinished.slice(1),
      previous:
        releaseTags(git(['tag', '--list', 'v*', '--sort=-v:refname'])).find(
          (tag) => tag !== unfinished
        ) ?? unfinished,
    };
  const tag = latestTag(git);
  if (!tag && !published)
    return {
      release: false,
      setup: true,
      reason:
        'No vX.Y.Z tag and nothing on npm yet: run `bun run bootstrap` once first.',
    };
  const previous =
    tag && published && semver.gt(published, tag.slice(1))
      ? `v${published}`
      : (tag ?? `v${published}`);
  if (tag && git(['merge-base', '--is-ancestor', 'HEAD', tag]) !== null)
    return { release: false, reason: `HEAD is already in ${tag}.` };
  const log = git(['log', '--format=%B%x00', tag ? `${tag}..HEAD` : 'HEAD']);
  if (log === null) throw new Error('Could not read release commit history.');
  const messages = log
    .split('\0')
    .map((message) => message.trim())
    .filter(Boolean);
  if (messages.length === 0)
    return { release: false, reason: `No commits since ${previous}.` };
  return {
    release: true,
    version: bumpVersion(previous, bumpFor(messages)),
    previous,
  };
}

const system: Git = (args) => {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  return result.status === 0 ? (result.stdout ?? '') : null;
};

/** The versions of the package on npm; empty when it is not there. */
function npmVersions(): string[] {
  const name = (
    JSON.parse(
      readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8')
    ) as { name: string }
  ).name;
  const result = spawnSync('npm', ['view', name, 'versions', '--json'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return [];
  let versions: unknown;
  try {
    versions = JSON.parse(result.stdout || '[]');
  } catch {
    return [];
  }
  return Array.isArray(versions)
    ? versions.filter((v): v is string => typeof v === 'string')
    : typeof versions === 'string'
      ? [versions]
      : [];
}

/** Whether the tag has a GitHub Release, as `gh` sees it with the run's token. */
const hasGitHubRelease: Finished = (tag) =>
  spawnSync('gh', ['release', 'view', tag], { stdio: 'ignore' }).status === 0;

if (import.meta.main) {
  const decision = decide(
    system,
    newestPublished(npmVersions()),
    hasGitHubRelease
  );
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  const note = (line: string) => {
    if (summary) appendFileSync(summary, `${line}\n`);
  };
  if (decision.release) {
    console.error(`${decision.previous} -> v${decision.version}`);
    note(`Releasing v${decision.version} (after ${decision.previous}).`);
    console.log(decision.version);
  } else if (decision.setup) {
    console.error(`::error::${decision.reason}`);
    note(`**Nothing was released.** ${decision.reason}`);
    process.exitCode = 1;
  } else {
    console.error(decision.reason);
    note(`Nothing to release: ${decision.reason}`);
  }
}
