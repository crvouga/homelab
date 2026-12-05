import { z } from 'zod';
import { CAPABILITIES } from './config';
import { FleetUsageError } from './errors';
import type { Capability } from './types';
import { TOOL_PROFILES, type ToolProfile } from '../bootstrap/worker-tools';
import {
  ExposureDeclarationSchema,
  type ExposureDeclaration,
} from './exposure';
import { featuresFault } from '../bootstrap/worker-features';
import type { FeaturesDefinition } from './definition';
import { validSessionLimit } from './agent-session-limit';

export interface WorkerPolicy {
  requiredCapabilities: Capability[];
  githubLogin: string;
  /** Vault userpass login each node uses for its own periodic token. */
  vaultUser: string;
  toolchain: 'mise.lock';
  unattendedSudo: true;
  neverSleep: true;
  /** Tool profiles every worker installs on top of the base tools. */
  toolProfiles?: ToolProfile[];
  /** Single tools pinned in homelab's mise.toml every worker installs. */
  tools?: string[];
  /** What every worker opens beyond loopback and the tailnet (src/exposure.ts). */
  exposure?: ExposureDeclaration;
  /** Features every worker has unless its own `features` say otherwise. */
  features?: FeaturesDefinition;
  /** How many agent sessions a worker runs at once before it refuses the
   * next (src/agent-session-limit.ts). Absent: nothing is refused. */
  agentSessionLimit?: number;
}

const REQUIRED = [
  'github',
  'vault',
  't3',
  'toolchain',
  'workstation',
  'worker',
] as const;

const unique = <T>(items: T[]): boolean => new Set(items).size === items.length;

const ToolProfilesSchema = z
  .array(z.enum(TOOL_PROFILES as unknown as [ToolProfile, ...ToolProfile[]]))
  .refine(unique);

const WorkerPolicySchema = z.strictObject({
  requiredCapabilities: z
    .array(z.enum(CAPABILITIES as unknown as [Capability, ...Capability[]]))
    .refine(
      (items) => unique(items) && REQUIRED.every((req) => items.includes(req))
    ),
  githubLogin: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/),
  vaultUser: z.string().regex(/^[a-zA-Z0-9_.-]{1,64}$/),
  toolchain: z.literal('mise.lock'),
  unattendedSudo: z.literal(true),
  neverSleep: z.literal(true),
  toolProfiles: ToolProfilesSchema.optional(),
  tools: z
    .array(z.string().regex(/^[a-z0-9@:/._-]{1,75}$/i))
    .refine(unique)
    .optional(),
  exposure: ExposureDeclarationSchema.optional(),
  features: z
    .custom<FeaturesDefinition>((value) => featuresFault(value) === null)
    .optional(),
  agentSessionLimit: z.custom<number>(validSessionLimit).optional(),
});

/** The first field of a worker policy that breaks its rule, or null. */
export function policyFault(value: Record<string, unknown>): string | null {
  const parsed = WorkerPolicySchema.safeParse(value);
  if (parsed.success) return null;
  const issue = parsed.error.issues[0];
  if (issue?.code === 'unrecognized_keys' && issue.keys[0])
    return issue.keys[0];
  return typeof issue?.path[0] === 'string' ? issue.path[0] : 'worker';
}

/** A list of known tool profiles, each once; null when it is not one. */
export function toolProfiles(value: unknown): ToolProfile[] | null {
  const parsed = ToolProfilesSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function parseWorkerPolicy(value: unknown): WorkerPolicy {
  const parsed = WorkerPolicySchema.safeParse(value);
  if (!parsed.success)
    throw new FleetUsageError(
      'Invalid mandatory worker policy. Workers require the locked toolchain, common services, unattended sudo and no sleep.'
    );
  return parsed.data as WorkerPolicy;
}
