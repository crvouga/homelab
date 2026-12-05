import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import type { Capability, FleetConfig, FleetNode } from './types';
import { FleetUsageError } from './errors';

export const CAPABILITIES: Capability[] = [
  'github',
  'vault',
  't3',
  'vscode',
  'toolchain',
  'services',
  'workstation',
  'worker',
];
export const DEFAULT_CONFIG = '.fleet.local.json';

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const absolutePath = (message: string) =>
  z
    .string({ error: message })
    .max(4096, message)
    .refine((v) => v.startsWith('/') && !/[\x00-\x1f\x7f]/.test(v), message);

const capabilityField = z.enum(
  CAPABILITIES as unknown as [Capability, ...Capability[]],
  {
    error: 'required must contain only capability names from workers --schema.',
  }
);

const FleetNodeSchema = z.strictObject(
  {
    id: z
      .string({ error: 'Node IDs must be lowercase names (1–63 characters).' })
      .regex(
        /^[a-z][a-z0-9-]{0,62}$/,
        'Node IDs must be lowercase names (1–63 characters).'
      ),
    ssh: z
      .string({
        error:
          'ssh must be a plain SSH alias or hostname, not options or user@host.',
      })
      .regex(
        /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,252}$/,
        'ssh must be a plain SSH alias or hostname, not options or user@host.'
      ),
    workspace: absolutePath('workspace must be an absolute POSIX path.'),
    runtime: absolutePath(
      'runtime must be an absolute POSIX path to Node or Bun.'
    ).optional(),
    required: z
      .array(capabilityField, {
        error:
          'required must contain only capability names from workers --schema.',
      })
      .refine(
        (items) => new Set(items).size === items.length,
        'required capabilities must be unique.'
      )
      .default(['github', 'vault', 't3', 'toolchain']),
    tailscaleId: z
      .string({
        error:
          'tailscaleId must be the explicitly enrolled stable Tailscale device ID.',
      })
      .regex(
        /^[a-zA-Z0-9:_-]{1,128}$/,
        'tailscaleId must be the explicitly enrolled stable Tailscale device ID.'
      )
      .optional(),
    t3EnvironmentId: z
      .string({ error: 'Invalid enrolled T3 environment identity.' })
      .regex(
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/,
        'Invalid enrolled T3 environment identity.'
      )
      .optional(),
    bootstrapViaSsh: z
      .boolean({
        error:
          'bootstrapViaSsh must explicitly authorize an existing trusted SSH bootstrap route.',
      })
      .optional(),
  },
  { error: 'Each node must be an object.' }
);

const FleetConfigSchema = z.strictObject(
  {
    $schema: z.string({ error: '$schema must be a string.' }).optional(),
    version: z.literal(1, { error: 'Expected version 1 and a nodes array.' }),
    nodes: z
      .array(FleetNodeSchema, {
        error: 'Expected version 1 and a nodes array.',
      })
      .min(1, 'Configure between 1 and 64 developer nodes.')
      .max(64, 'Configure between 1 and 64 developer nodes.')
      .refine(
        (nodes) => new Set(nodes.map((node) => node.id)).size === nodes.length,
        'Node IDs must be unique.'
      ),
  },
  { error: 'Fleet configuration must be an object.' }
);

export function parseConfig(value: unknown): FleetConfig {
  const parsed = FleetConfigSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    if (issue?.code === 'unrecognized_keys') {
      throw new FleetUsageError(
        'Unknown configuration field. Run workers --schema.'
      );
    }
    throw new FleetUsageError(
      issue?.message ?? 'Fleet configuration must be an object.'
    );
  }
  const nodes: FleetNode[] = parsed.data.nodes.map((node) => ({
    id: node.id,
    ssh: node.ssh,
    workspace: node.workspace,
    required: node.required,
    ...(node.bootstrapViaSsh === true ? { bootstrapViaSsh: true } : {}),
    ...(node.tailscaleId !== undefined
      ? { tailscaleId: node.tailscaleId }
      : {}),
    ...(node.t3EnvironmentId !== undefined
      ? { t3EnvironmentId: node.t3EnvironmentId }
      : {}),
    ...(node.runtime !== undefined ? { runtime: node.runtime } : {}),
  }));
  return { version: 1, nodes };
}

export async function loadConfig(path: string): Promise<FleetConfig> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new FleetUsageError(
      'Cannot read fleet config. Run homelab enroll or use --config PATH.'
    );
  }
  return parseConfig(value);
}

export function selectNodes(config: FleetConfig, ids: string[]): FleetNode[] {
  if (ids.some((id) => !config.nodes.some((node) => node.id === id))) {
    throw new FleetUsageError('Unknown node selection. Run workers --json.');
  }
  return ids.length === 0
    ? config.nodes
    : config.nodes.filter((node) => ids.includes(node.id));
}
