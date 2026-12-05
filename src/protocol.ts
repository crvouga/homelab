import { z } from 'zod';
import { FINGERPRINT_FILES } from './input-hashes';
import type { Check, Snapshot } from './types';

// A worker apply can include the full toolchain and per-account measurements.
export const MAX_CONVERGENCE_CHECKS = 512;

const durationField = z.number().int().min(0).max(86_400_000).optional();

const RemedySchema = z
  .object({
    action: z.string().max(1999),
    command: z.string().optional(),
  })
  .transform(({ action, command }) => ({
    action,
    ...(command ? { command } : {}),
  }));

export const CheckSchema: z.ZodType<Check> = z
  .object({
    id: z.string().regex(/^[a-z0-9:._-]{1,100}$/),
    status: z.enum(['pass', 'warn', 'fail', 'skip', 'not-applicable']),
    summary: z.string().max(2000),
    required: z.boolean().optional(),
    phaseDurationMs: durationField,
    durationMs: durationField,
    reused: z.enum(['verify-cache', 'receipt']).optional(),
    remedy: RemedySchema.optional(),
  })
  .transform((value) => {
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (entry !== undefined) cleaned[key] = entry;
    }
    return cleaned as unknown as Check;
  });

const hashField = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();

const SnapshotSchema = z.object({
  version: z.literal(1),
  platform: z.string(),
  fingerprint: z.object({
    head: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .nullable(),
    files: z
      .record(z.string(), hashField)
      .refine((files) =>
        Object.keys(files).every((key) => FINGERPRINT_FILES.includes(key))
      ),
  }),
  checks: z.array(CheckSchema).max(200),
});

export function validCheck(value: unknown): value is Check {
  return CheckSchema.safeParse(value).success;
}

export function validSnapshot(value: unknown): value is Snapshot {
  return SnapshotSchema.safeParse(value).success;
}

export function decodeSnapshot(output: string): Snapshot | null {
  try {
    const parsed = SnapshotSchema.safeParse(JSON.parse(output));
    return parsed.success ? (parsed.data as Snapshot) : null;
  } catch {
    return null;
  }
}

export function cleanCheck(check: Check): Check {
  const parsed = CheckSchema.safeParse(check);
  if (!parsed.success) return check;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) cleaned[key] = value;
  }
  return cleaned as unknown as Check;
}
