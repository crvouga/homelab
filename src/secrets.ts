import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

/** The secrets fleet code needs, by what they are for. Where each one is kept
 * is the fleet's own choice, declared under `secrets` in its configuration.
 */
export const SECRET_NAMES = [
  'proxy-client-key',
  'monitoring-account-password',
  'monitoring-tunnel-token',
  'proxy-tunnel-token',
] as const;
/** Secrets a fleet may leave undeclared. A Vault fleet that names no location
 * for the GitHub token keeps it where homelab always read it (see
 * `vaultLocation`); the others are needed only by a feature the fleet
 * declares, and are otherwise unavailable.
 */
export const OPTIONAL_SECRET_NAMES = [
  'github-token',
  'rdp-password',
  // The off-machine storage of the monitoring hub's backups
  // (services.monitoring.backups).
  'monitoring-backup-access-key',
  'monitoring-backup-secret-key',
  // Where notify notifies (notify.targets).
  'notify-webhook-url',
  'notify-ntfy-url',
  // A short-lived, single-use, tagged Tailscale auth key a new worker joins
  // the tailnet with (provision).
  'tailnet-auth-key',
  // An API credential of the tailnet's control plane (tailnet in fleet.json)
  // that creates one single-use key per new worker. It stays on the manager:
  // no worker ever receives it.
  'tailnet-admin',
] as const;
export type SecretName =
  (typeof SECRET_NAMES)[number] | (typeof OPTIONAL_SECRET_NAMES)[number];

/** A secret's location in a Vault KV v2 mount. */
export type VaultLocation = { path: string; field: string };
export type SecretsConfig =
  | { provider: 'env' }
  | { provider: 'file'; directory?: string }
  | { provider: 'sops'; file: string }
  | {
      provider: 'vault';
      address: string;
      mount: string;
      locations: VaultLocations;
    };
export type VaultLocations = Record<
  (typeof SECRET_NAMES)[number],
  VaultLocation
> &
  Partial<Record<(typeof OPTIONAL_SECRET_NAMES)[number], VaultLocation>>;

/** Runs a command and returns its stdout, or null when it fails. */
export type SecretCommand = (
  argv: string[],
  env?: Record<string, string>
) => Promise<string | null>;

/** One read of one secret for this node. Null when it is not available; the
 * value is never logged, printed or placed in argv. `node` names a node's own
 * copy of a secret that is kept once per node (`secretVariant`).
 */
export interface SecretsProvider {
  (name: SecretName, node?: string): Promise<string | null>;
  /** Why a read gave nothing (`secretsLogin`). A reader that got no secret
   * answers through `unreadSecret` in src/secrets-blocked.ts, which asks
   * this: the provider it read from is all it needs.
   */
  login: () => Promise<SecretsLogin>;
}

const present = (value: string | null | undefined): string | null =>
  value?.trim() ? value.trim() : null;

/** `proxy-client-key` is read from `HOMELAB_SECRET_PROXY_CLIENT_KEY`. */
export const envName = (name: SecretName, node?: string): string =>
  `HOMELAB_SECRET_${secretVariant(name, node).toUpperCase().replaceAll('-', '_')}`;

/** The name of a node's own copy of a secret: `github-token` of `worker-one`
 * is `github-token-worker-one` (`HOMELAB_SECRET_GITHUB_TOKEN_WORKER_ONE`, the
 * file or sops key `github-token-worker-one`, the Vault field `FIELD_WORKER_ONE`).
 */
export const secretVariant = (name: SecretName, node?: string): string =>
  node ? `${name}-${node}` : name;

/** Where a Vault fleet keeps a secret. The GitHub token was always read from
 * the field `GITHUB_TOKEN` beside the proxy client key; a fleet that names no
 * location of its own keeps it there.
 */
export function vaultLocation(
  config: Extract<SecretsConfig, { provider: 'vault' }>,
  name: SecretName,
  node?: string
): VaultLocation | null {
  const location =
    config.locations[name as keyof typeof config.locations] ??
    (name === 'github-token'
      ? {
          path: config.locations['proxy-client-key'].path,
          field: 'GITHUB_TOKEN',
        }
      : null);
  if (!location) return null;
  return node
    ? {
        path: location.path,
        field: `${location.field}_${node.toUpperCase().replaceAll('-', '_')}`,
      }
    : location;
}

export function secretsProvider(
  config: SecretsConfig,
  options: {
    env?: NodeJS.ProcessEnv;
    run?: SecretCommand;
    home?: string;
  } = {}
): SecretsProvider {
  const run = options.run ?? execute;
  return Object.assign(reader(config, { ...options, run }), {
    login: secretsLogin(config, { run }),
  });
}

function reader(
  config: SecretsConfig,
  options: { env?: NodeJS.ProcessEnv; run: SecretCommand; home?: string }
): (name: SecretName, node?: string) => Promise<string | null> {
  const env = options.env ?? process.env;
  const run = options.run;
  if (config.provider === 'env')
    return async (name, node) =>
      present(
        env[envName(name, node)] ??
          env[envName(name, node).replace('HOMELAB_', 'DEVFLEET_')]
      );
  if (config.provider === 'file') {
    // One private file per secret, named after it.
    const directory =
      config.directory ??
      join(options.home ?? homedir(), '.config/homelab/secrets');
    return async (name, node) =>
      present(
        await readFile(
          join(directory, secretVariant(name, node)),
          'utf8'
        ).catch(() => null)
      );
  }
  if (config.provider === 'sops')
    // An age- (or KMS-) encrypted document with one top-level key per secret.
    return async (name, node) =>
      present(
        await run([
          'sops',
          '--decrypt',
          '--extract',
          `["${secretVariant(name, node)}"]`,
          config.file,
        ])
      );
  return async (name, node) => {
    const location = vaultLocation(config, name, node);
    if (!location) return null;
    return present(
      await run([
        'vault',
        'kv',
        'get',
        `-address=${config.address}`,
        `-mount=${config.mount}`,
        `-field=${location.field}`,
        location.path,
      ])
    );
  };
}

/** Why this node's provider gave no secret: `held` when it can be read, so
 * the secret itself is not there; `required` when the provider answers but
 * this node holds no login to it; `unreachable` when the provider does not
 * answer at all, which no login repairs.
 */
export type SecretsLogin = 'held' | 'required' | 'unreachable';

/** Tells a provider that cannot be read from a secret it does not hold, for
 * a check that got no secret: asked only then, never before a read. Only
 * Vault has a login (the node's own session); a secret the environment, a
 * file or a sops document does not hold is absent. The session is measured
 * the way the check that owns it does, by looking the token up, and nothing
 * the lookup prints is kept: it holds the token. A lookup that fails says
 * nothing about why, so Vault is then asked for its status, which needs no
 * login: an unsealed Vault that answers leaves the login, and one that is
 * sealed, absent or out of reach is unreachable.
 */
export function secretsLogin(
  config: SecretsConfig,
  options: { run?: SecretCommand } = {}
): () => Promise<SecretsLogin> {
  if (config.provider !== 'vault') return () => Promise.resolve('held');
  const run = options.run ?? execute;
  return async () => {
    if ((await run(vaultTokenLookup(config.address))) !== null) return 'held';
    return (await run(vaultStatus(config.address))) === null
      ? 'unreachable'
      : 'required';
  };
}

/** Whether this machine's Vault session answers. Prints the token. */
export const vaultTokenLookup = (address: string): string[] => [
  'vault',
  'token',
  'lookup',
  `-address=${address}`,
  '-format=json',
];

/** Whether Vault answers and is unsealed; needs no login. It exits 0 only
 * then: 2 when sealed, 1 when it cannot be reached.
 */
export const vaultStatus = (address: string): string[] => [
  'vault',
  'status',
  `-address=${address}`,
  '-format=json',
];
const execute: SecretCommand = (argv) =>
  new Promise((resolve) => {
    const child = spawn(argv[0]!, argv.slice(1), {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 20_000,
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length < 65_536) output += chunk.toString('utf8');
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? output : null));
  });

const secretText = z.string().min(1).max(512);
const VaultLocationSchema = z.strictObject({
  path: secretText,
  field: secretText,
});
const VaultLocationsSchema = z.strictObject({
  ...Object.fromEntries(
    SECRET_NAMES.map((name) => [name, VaultLocationSchema])
  ),
  ...Object.fromEntries(
    OPTIONAL_SECRET_NAMES.map((name) => [name, VaultLocationSchema.optional()])
  ),
});

const SecretsConfigSchema = z.discriminatedUnion('provider', [
  z.strictObject({ provider: z.literal('env') }),
  z.strictObject({
    provider: z.literal('file'),
    directory: secretText.optional(),
  }),
  z.strictObject({ provider: z.literal('sops'), file: secretText }),
  z.strictObject({
    provider: z.literal('vault'),
    address: secretText.regex(/^https:\/\/[A-Za-z0-9.-]{1,253}$/),
    mount: secretText,
    locations: VaultLocationsSchema,
  }),
]);

/** The `secrets` block of a fleet configuration, or null when it is invalid. */
export function parseSecretsConfig(value: unknown): SecretsConfig | null {
  const parsed = SecretsConfigSchema.safeParse(value);
  return parsed.success ? (parsed.data as SecretsConfig) : null;
}
