import { existsSync, readFileSync, statSync } from 'node:fs';
import { z } from 'zod';
import { record } from '../config';
import { FleetUsageError } from '../errors';
import { atomicWriteFileSync } from '../pull/atomic-write';

/** Where the fleet's state is kept for good. An S3-compatible bucket (AWS S3,
 * Cloudflare R2, Backblaze B2, MinIO) is the usual one; a directory on an
 * attached disk or a mounted share works the same way.
 */
export type Bucket =
  | {
      kind: 's3';
      bucket: string;
      /** Omitted for AWS S3 itself. */
      endpoint?: string;
      region?: string;
      /** Key prefix, so one bucket can hold more than this fleet's state. */
      prefix: string;
      /** Omitted to use the standard AWS environment or profile. */
      accessKeyId?: string;
      secretAccessKey?: string;
    }
  | { kind: 'directory'; path: string };

export const DEFAULT_PREFIX = 'homelab';

const ENDPOINT =
  /^(https:\/\/[A-Za-z0-9.-]{1,253}(:\d{1,5})?|http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?)$/;
const KEY = /^[\x21-\x7e]{1,512}$/;

function invalid(reason: string): never {
  throw new FleetUsageError(`Invalid bucket settings: ${reason}`);
}

const DirectoryBucketSchema = z.strictObject({
  version: z.literal(1).optional(),
  directory: z
    .string({ error: 'directory must be an absolute path.' })
    .regex(
      /^\/[^\x00-\x1f\x7f]{1,4000}$/,
      'directory must be an absolute path.'
    ),
});

const S3BucketSchema = z
  .strictObject({
    version: z.literal(1).optional(),
    bucket: z
      .string({ error: 'bucket must be a bucket name.' })
      .regex(
        /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/,
        'bucket must be a bucket name.'
      ),
    endpoint: z
      .string({ error: 'endpoint must be an https:// origin without a path.' })
      .regex(ENDPOINT, 'endpoint must be an https:// origin without a path.')
      .optional(),
    region: z
      .string({
        error: 'region must be a region name such as auto or us-east-1.',
      })
      .regex(
        /^[a-z0-9-]{1,32}$/,
        'region must be a region name such as auto or us-east-1.'
      )
      .optional(),
    prefix: z
      .string({ error: 'prefix must be a plain key prefix such as homelab.' })
      .regex(
        /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/,
        'prefix must be a plain key prefix such as homelab.'
      )
      .refine(
        (v) => !v.includes('..') && !v.endsWith('/'),
        'prefix must be a plain key prefix such as homelab.'
      )
      .optional(),
    accessKeyId: z
      .string({
        error: 'accessKeyId and secretAccessKey must be given together.',
      })
      .regex(KEY, 'accessKeyId and secretAccessKey must be given together.')
      .optional(),
    secretAccessKey: z
      .string({
        error: 'accessKeyId and secretAccessKey must be given together.',
      })
      .regex(KEY, 'accessKeyId and secretAccessKey must be given together.')
      .optional(),
  })
  .refine(
    (v) => (v.accessKeyId === undefined) === (v.secretAccessKey === undefined),
    'accessKeyId and secretAccessKey must be given together.'
  );

function credentials(
  value: Record<string, unknown>
): { accessKeyId: string; secretAccessKey: string } | Record<string, never> {
  const { accessKeyId, secretAccessKey } = value;
  if (accessKeyId === undefined && secretAccessKey === undefined) return {};
  if (
    typeof accessKeyId !== 'string' ||
    !KEY.test(accessKeyId) ||
    typeof secretAccessKey !== 'string' ||
    !KEY.test(secretAccessKey)
  )
    invalid('accessKeyId and secretAccessKey must be given together.');
  return { accessKeyId, secretAccessKey };
}

function parseDirectoryBucket(value: Record<string, unknown>): Bucket {
  const parsed = DirectoryBucketSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid(
      issue?.code === 'unrecognized_keys'
        ? 'a directory takes no other setting.'
        : (issue?.message ?? 'directory must be an absolute path.')
    );
  }
  return { kind: 'directory', path: parsed.data.directory };
}

function parseS3Bucket(value: Record<string, unknown>): Bucket {
  const parsed = S3BucketSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    invalid(
      issue?.code === 'unrecognized_keys'
        ? 'unknown setting.'
        : (issue?.message ?? 'unknown setting.')
    );
  }
  const { bucket, endpoint, region, prefix, accessKeyId, secretAccessKey } =
    parsed.data;
  return {
    kind: 's3',
    bucket,
    ...(endpoint ? { endpoint } : {}),
    ...(region ? { region } : {}),
    prefix: prefix ?? DEFAULT_PREFIX,
    ...(accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : {}),
  };
}

/** The contents of bucket.json, or the same fields from `state --init`. */
export function parseBucket(value: unknown): Bucket {
  if (!record(value)) return invalid('expected a JSON object.');
  if (value['version'] !== undefined && value['version'] !== 1)
    invalid('unsupported version.');
  return value['directory'] !== undefined
    ? parseDirectoryBucket(value)
    : parseS3Bucket(value);
}

/** The environment a homelab command takes the bucket's credentials from. */
export const ACCESS_KEY_ID_ENV = 'HOMELAB_BUCKET_ACCESS_KEY_ID';
export const SECRET_ACCESS_KEY_ENV = 'HOMELAB_BUCKET_SECRET_ACCESS_KEY';

/** Where a fleet configuration says its state is kept: a bucket's location
 * without credentials, which never belong in a file kept in Git.
 */
export type BucketLocation =
  | { bucket: string; endpoint?: string; region?: string; prefix?: string }
  | { directory: string };

const LOCATION = ['bucket', 'endpoint', 'region', 'prefix', 'directory'];

/** The `state` block of a fleet configuration. */
export function parseLocation(value: unknown): Bucket {
  if (!record(value)) return invalid('expected a JSON object.');
  if ('accessKeyId' in value || 'secretAccessKey' in value)
    invalid(
      `credentials do not belong in the fleet configuration. Set ${ACCESS_KEY_ID_ENV} and ${SECRET_ACCESS_KEY_ENV} instead.`
    );
  if (Object.keys(value).some((key) => !LOCATION.includes(key)))
    invalid('unknown setting.');
  return parseBucket(value);
}

type S3Bucket = Extract<Bucket, { kind: 's3' }>;

/** The same bucket, reached with these credentials instead of its own. */
export function withCredentials(
  bucket: S3Bucket,
  given: { accessKeyId?: string; secretAccessKey?: string }
): S3Bucket {
  const { accessKeyId: _id, secretAccessKey: _secret, ...place } = bucket;
  return { ...place, ...credentials(given) };
}

/** Null when this machine has no bucket. The file holds credentials, so one
 * that other users can read is refused rather than used.
 */
export function readBucket(path: string): Bucket | null {
  if (!existsSync(path)) return null;
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0)
    throw new FleetUsageError(
      `${path} holds bucket credentials and must be private. Run chmod 600 on it.`
    );
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return invalid('the file is not JSON.');
  }
  return parseBucket(value);
}

export function writeBucket(path: string, bucket: Bucket): void {
  const { kind, ...settings } = bucket;
  const body =
    kind === 'directory'
      ? { version: 1, directory: bucket.path }
      : { version: 1, ...settings };
  atomicWriteFileSync(path, JSON.stringify(body, null, 2) + '\n');
}

/** What a report may say about the bucket: never a credential. */
export function describeBucket(bucket: Bucket | null): Record<string, unknown> {
  if (!bucket) return { configured: false };
  if (bucket.kind === 'directory')
    return { configured: true, kind: 'directory', directory: bucket.path };
  return {
    configured: true,
    kind: 's3',
    bucket: bucket.bucket,
    ...(bucket.endpoint ? { endpoint: bucket.endpoint } : {}),
    ...(bucket.region ? { region: bucket.region } : {}),
    prefix: bucket.prefix,
  };
}

/** The same target replicates the same database; a different one starts over. */
export function bucketIdentity(bucket: Bucket): string {
  return bucket.kind === 'directory'
    ? `directory:${bucket.path}`
    : `s3:${bucket.endpoint ?? 'aws'}/${bucket.bucket}/${bucket.prefix}`;
}
