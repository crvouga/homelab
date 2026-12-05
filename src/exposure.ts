import { z } from 'zod';
import type { FleetDefinition } from './definition';

/** What a worker opens beyond loopback and the tailnet (docs/ubuntu-sync.md,
 * Exposure). Declared fleet-wide as `worker.exposure` and per worker as
 * `exposure`; a field a worker names replaces the fleet-wide one. Applied by
 * ansible/ubuntu/tasks/firewall.yml and ssh.yml, measured as worker:exposure
 * and worker:public-reachability.
 */
export interface ExposurePolicy {
  /** Break-glass: the SSH port stays open on every interface. */
  publicSsh: boolean;
  /** Opened on every interface; a listener on one is allowed. */
  publicPorts: PublicPort[];
  /** Ports of services that cannot bind one address, such as a remote
   * desktop: closed by a rule of their own to everything but loopback and
   * the tailnet, containers included. A listener on one is allowed once that
   * rule is measured in the loaded firewall. Never opens anything. */
  tailnetOnlyPorts: PublicPort[];
  /** A listener outside the allow-list that no fleet service owns, such as
   * an agent's development server (named apart, as
   * WORKER_AGENT_LISTENER_UNRESTRICTED): reported as a warning or a failure.
   * The firewall closes it either way.
   */
  otherListeners: 'warn' | 'fail';
}
export interface PublicPort {
  protocol: 'tcp' | 'udp';
  port: number;
}
export type ExposureDeclaration = Partial<ExposurePolicy>;

/** Nothing public: inbound only over loopback and the tailnet. */
export const DEFAULT_EXPOSURE: ExposurePolicy = {
  publicSsh: false,
  publicPorts: [],
  tailnetOnlyPorts: [],
  otherListeners: 'warn',
};

export const EXPOSURE_EXPECTED =
  'publicSsh (true or false), publicPorts and tailnetOnlyPorts (lists of {protocol: tcp or udp, port}, each port once and in one list only) and otherListeners ("warn" or "fail")';

const PublicPortSchema = z.strictObject({
  protocol: z.enum(['tcp', 'udp']),
  port: z.number().int().min(1).max(65535),
});

const PublicPortsSchema = z
  .array(PublicPortSchema)
  .max(32)
  .refine(
    (ports) =>
      new Set(ports.map((entry) => `${entry.protocol}/${entry.port}`)).size ===
      ports.length
  );

export const ExposureDeclarationSchema = z
  .strictObject({
    publicSsh: z.boolean().optional(),
    publicPorts: PublicPortsSchema.optional(),
    tailnetOnlyPorts: PublicPortsSchema.optional(),
    otherListeners: z.enum(['warn', 'fail']).optional(),
  })
  .refine((declared) => !portInBothLists(declared as ExposureDeclaration));

/** An exposure declaration, or null when it is not one. */
export function parseExposure(value: unknown): ExposureDeclaration | null {
  const parsed = ExposureDeclarationSchema.safeParse(value);
  return parsed.success ? (parsed.data as ExposureDeclaration) : null;
}

/** Whether a port is both opened to everyone and held to the tailnet: one
 * list contradicts the other, so neither is applied. */
export function portInBothLists(
  policy: Pick<ExposureDeclaration, 'publicPorts' | 'tailnetOnlyPorts'>
): boolean {
  const open = new Set(
    (policy.publicPorts ?? []).map((entry) => `${entry.protocol}/${entry.port}`)
  );
  return (policy.tailnetOnlyPorts ?? []).some((entry) =>
    open.has(`${entry.protocol}/${entry.port}`)
  );
}

/** The policy one worker runs under: the default, then the fleet-wide
 * declaration, then the worker's own.
 */
export function effectiveExposure(
  fleetWide: ExposureDeclaration | undefined,
  own: ExposureDeclaration | undefined
): ExposurePolicy {
  return { ...DEFAULT_EXPOSURE, ...fleetWide, ...own };
}

/** What a worker opens and listens on, from the fleet configuration. */
export interface WorkerExposure {
  policy: ExposurePolicy;
  /** The port sshd listens on (network.sshPort; 22 when undeclared). */
  sshPort: number;
  /** The port T3 serves on loopback (network.t3Port; 3773). */
  t3Port: number;
}

export function workerExposure(
  definition: Pick<FleetDefinition, 'worker' | 'workers'>,
  node: string
): WorkerExposure {
  const machine = definition.workers.find((entry) => entry.id === node);
  const policy = effectiveExposure(
    definition.worker?.exposure,
    machine?.exposure
  );
  const sharing = machine?.screenSharing;
  if (
    sharing &&
    !policy.tailnetOnlyPorts.some(
      (p) => p.protocol === 'tcp' && p.port === sharing.port
    )
  ) {
    policy.tailnetOnlyPorts = [
      ...policy.tailnetOnlyPorts,
      { protocol: 'tcp', port: sharing.port },
    ];
  }
  return {
    policy,
    sshPort: machine?.network?.sshPort ?? 22,
    t3Port: machine?.network?.t3Port ?? 3773,
  };
}
