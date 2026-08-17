import { z } from 'zod';
import { relativePathSchema, rootIdSchema, sha256Schema } from './paths.js';

/**
 * The job catalog.
 *
 * Every action the control plane can ask a desktop to perform is named here,
 * with a schema describing exactly which parameters it accepts. There is no
 * "run this string" job, by design: a compromised database, a leaked anon key,
 * or a bug in the PWA can only ever select an entry from this list and supply
 * arguments that survive validation. The blast radius of the cloud half of the
 * system is therefore bounded by what is written in this file.
 *
 * Both halves import this module. The agent re-validates every dispatched job
 * against the catalog before touching PowerShell — it treats the database as
 * untrusted input, not as a source of instructions.
 */

/** How much damage a job could do if it were dispatched maliciously. */
export const RISK_LEVELS = ['read', 'write', 'system'] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export const JOB_KINDS = [
  // Diagnostics — read-only inspection.
  'telemetry.snapshot',
  'diagnostics.battery',
  'diagnostics.thermal',
  'diagnostics.cpu',
  'diagnostics.storage',
  'diagnostics.network',
  // Security auditing — read-only.
  'security.audit',
  'security.autoruns',
  'security.listeners',
  'security.defender',
  // Backup — writes to a configured destination root.
  'backup.run',
  'backup.verify',
  // Hardware automation — touches device state, needs elevation.
  'hardware.inventory',
  'hardware.usb.reenumerate',
  'hardware.device.rescan',
  // File mirroring.
  'mirror.scan',
  'mirror.push',
  'mirror.pull',
] as const;

export type JobKind = (typeof JOB_KINDS)[number];

export const jobKindSchema = z.enum(JOB_KINDS);

export const JOB_STATUSES = [
  'queued',
  'claimed',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'expired',
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const TERMINAL_JOB_STATUSES: readonly JobStatus[] = [
  'succeeded',
  'failed',
  'cancelled',
  'expired',
];

export function isTerminalStatus(status: JobStatus): boolean {
  return TERMINAL_JOB_STATUSES.includes(status);
}

// ---------------------------------------------------------------------------
// Parameter schemas
// ---------------------------------------------------------------------------

const noParams = z.object({}).strict();

/** Bounded so a dispatched job cannot ask the agent to walk an entire volume. */
const scanDepth = z.number().int().min(1).max(16).default(6);

const backupParams = z
  .object({
    sourceRootId: rootIdSchema,
    destRootId: rootIdSchema,
    /** Optional subtree of the source root. Omit to back up the whole root. */
    subPath: relativePathSchema.optional(),
    /**
     * Mirror deletes the destination copy of files removed at the source.
     * Defaults off: a sync bug should not be able to erase a backup.
     */
    mirrorDeletes: z.boolean().default(false),
    /**
     * Backups are written as plain files by default, matching the request for
     * unencrypted local backups. See docs/SECURITY.md for what that means for
     * anyone who can read the destination volume.
     */
    encrypt: z.boolean().default(false),
    /**
     * Directory names to skip. Constrained rather than free text because these
     * become robocopy /XD arguments: PowerShell parses an argument token in
     * argument mode, where a comma builds an array and a leading dash reads as
     * a parameter name. Excluding those characters here means neither can
     * happen regardless of how the value is quoted downstream.
     */
    excludeDirs: z
      .array(
        z
          .string()
          .min(1)
          .max(128)
          .regex(
            /^[A-Za-z0-9._][A-Za-z0-9._ -]*$/,
            'exclude entries must be plain directory names without separators, commas, or a leading dash',
          ),
      )
      .max(64)
      .default([]),
  })
  .strict();

const backupVerifyParams = z
  .object({
    sourceRootId: rootIdSchema,
    destRootId: rootIdSchema,
    subPath: relativePathSchema.optional(),
    sampleSize: z.number().int().min(1).max(5000).default(250),
  })
  .strict();

const usbReenumerateParams = z
  .object({
    /**
     * Restricted to USB hubs and controllers. Disabling an arbitrary device
     * class from the cloud is an easy way to take a machine off its own
     * network or lose its boot disk.
     */
    scope: z.enum(['hubs', 'controllers']).default('hubs'),
    /** Instance path of a single device, when targeting one specifically. */
    instanceId: z
      .string()
      .min(3)
      .max(256)
      .regex(
        /^[A-Za-z0-9\\&_.{}\-#]+$/,
        'instanceId contains characters that are not valid in a PnP device path',
      )
      .optional(),
    settleMs: z.number().int().min(250).max(15_000).default(2_000),
  })
  .strict();

const mirrorScanParams = z
  .object({
    rootId: rootIdSchema,
    subPath: relativePathSchema.optional(),
    maxDepth: scanDepth,
    includeHidden: z.boolean().default(false),
  })
  .strict();

const mirrorTransferParams = z
  .object({
    rootId: rootIdSchema,
    path: relativePathSchema,
    /** Guards against clobbering a file that changed since the UI last looked. */
    expectedSha256: sha256Schema.optional(),
  })
  .strict();

const topProcessParams = z
  .object({
    topN: z.number().int().min(1).max(50).default(10),
  })
  .strict();

const listenerParams = z
  .object({
    includeLoopback: z.boolean().default(false),
  })
  .strict();

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------

export interface JobDefinition {
  readonly kind: JobKind;
  readonly summary: string;
  /**
   * PowerShell script the agent runs for this job. Resolved against the
   * agent's own script directory — never against anything the cloud supplies.
   */
  readonly script: string;
  readonly params: z.ZodTypeAny;
  readonly risk: RiskLevel;
  /** Job fails fast rather than running unelevated and reporting partial data. */
  readonly requiresElevation: boolean;
  /** UI must collect an explicit confirmation before queueing. */
  readonly requiresConfirmation: boolean;
  readonly timeoutMs: number;
}

function define(def: JobDefinition): JobDefinition {
  return Object.freeze(def);
}

export const JOB_CATALOG: Readonly<Record<JobKind, JobDefinition>> = Object.freeze({
  'telemetry.snapshot': define({
    kind: 'telemetry.snapshot',
    summary: 'Capture a full CPU, memory, storage, battery, and thermal snapshot.',
    script: 'Get-SystemTelemetry.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 60_000,
  }),
  'diagnostics.battery': define({
    kind: 'diagnostics.battery',
    summary: 'Report battery design capacity, full-charge capacity, and wear level.',
    script: 'Get-BatteryHealth.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 90_000,
  }),
  'diagnostics.thermal': define({
    kind: 'diagnostics.thermal',
    summary: 'Read thermal zone temperatures and detect throttling.',
    script: 'Get-ThermalReport.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 45_000,
  }),
  'diagnostics.cpu': define({
    kind: 'diagnostics.cpu',
    summary: 'Sample CPU load and list the heaviest processes.',
    script: 'Get-CpuLoad.ps1',
    params: topProcessParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 45_000,
  }),
  'diagnostics.storage': define({
    kind: 'diagnostics.storage',
    summary: 'Report volume capacity and per-disk SMART health.',
    script: 'Get-StorageHealth.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 60_000,
  }),
  'diagnostics.network': define({
    kind: 'diagnostics.network',
    summary: 'List network adapters, link speed, and current throughput.',
    script: 'Get-NetworkStatus.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 45_000,
  }),
  'security.audit': define({
    kind: 'security.audit',
    summary: 'Composite audit: autoruns, listeners, Defender state, and recent installs.',
    script: 'Get-SecurityAudit.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: true,
    requiresConfirmation: false,
    timeoutMs: 180_000,
  }),
  'security.autoruns': define({
    kind: 'security.autoruns',
    summary: 'Enumerate startup entries, scheduled tasks, and auto-start services.',
    script: 'Get-AutorunInventory.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: true,
    requiresConfirmation: false,
    timeoutMs: 120_000,
  }),
  'security.listeners': define({
    kind: 'security.listeners',
    summary: 'List listening sockets with the owning process and signature status.',
    script: 'Get-NetworkListeners.ps1',
    params: listenerParams,
    risk: 'read',
    requiresElevation: true,
    requiresConfirmation: false,
    timeoutMs: 60_000,
  }),
  'security.defender': define({
    kind: 'security.defender',
    summary: 'Report Microsoft Defender status, signature age, and threat history.',
    script: 'Get-DefenderStatus.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 60_000,
  }),
  'backup.run': define({
    kind: 'backup.run',
    summary: 'Copy a configured source root to a configured destination root.',
    script: 'Invoke-LocalBackup.ps1',
    params: backupParams,
    risk: 'write',
    requiresElevation: false,
    requiresConfirmation: true,
    timeoutMs: 6 * 60 * 60 * 1000,
  }),
  'backup.verify': define({
    kind: 'backup.verify',
    summary: 'Hash-compare a sample of backed-up files against their sources.',
    script: 'Test-BackupIntegrity.ps1',
    params: backupVerifyParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 60 * 60 * 1000,
  }),
  'hardware.inventory': define({
    kind: 'hardware.inventory',
    summary: 'Enumerate PnP devices with driver, status, and bus location.',
    script: 'Get-HardwareInventory.ps1',
    params: noParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 90_000,
  }),
  'hardware.usb.reenumerate': define({
    kind: 'hardware.usb.reenumerate',
    summary: 'Cycle USB hubs or controllers to force bus re-enumeration.',
    script: 'Reset-UsbBus.ps1',
    params: usbReenumerateParams,
    risk: 'system',
    requiresElevation: true,
    requiresConfirmation: true,
    timeoutMs: 120_000,
  }),
  'hardware.device.rescan': define({
    kind: 'hardware.device.rescan',
    summary: 'Trigger a Plug and Play rescan for newly attached hardware.',
    script: 'Invoke-DeviceRescan.ps1',
    params: noParams,
    risk: 'system',
    requiresElevation: true,
    requiresConfirmation: true,
    timeoutMs: 90_000,
  }),
  'mirror.scan': define({
    kind: 'mirror.scan',
    summary: 'Index a mirrored root and report file hashes and sizes.',
    script: 'Get-MirrorIndex.ps1',
    params: mirrorScanParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 15 * 60 * 1000,
  }),
  'mirror.push': define({
    kind: 'mirror.push',
    summary: 'Upload a local file to cloud storage.',
    script: '',
    params: mirrorTransferParams,
    risk: 'read',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 10 * 60 * 1000,
  }),
  'mirror.pull': define({
    kind: 'mirror.pull',
    summary: 'Download a file from cloud storage and write it into a mirrored root.',
    script: '',
    params: mirrorTransferParams,
    risk: 'write',
    requiresElevation: false,
    requiresConfirmation: false,
    timeoutMs: 10 * 60 * 1000,
  }),
});

/**
 * `mirror.push` and `mirror.pull` are handled natively in the agent (they move
 * bytes over HTTP rather than shelling out), so they intentionally carry no
 * script. Everything else must name one.
 */
export const NATIVE_JOB_KINDS: readonly JobKind[] = ['mirror.push', 'mirror.pull'];

export function isNativeJob(kind: JobKind): boolean {
  return NATIVE_JOB_KINDS.includes(kind);
}

export function getJobDefinition(kind: string): JobDefinition | undefined {
  const parsed = jobKindSchema.safeParse(kind);
  if (!parsed.success) return undefined;
  return JOB_CATALOG[parsed.data];
}

export type JobValidation =
  | { ok: true; kind: JobKind; definition: JobDefinition; params: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validate a job as it arrived from the database.
 *
 * Called on the agent before anything is executed, and in the UI before a job
 * is queued. An unknown kind or a parameter that fails its schema is rejected
 * outright rather than coerced into something runnable.
 */
export function validateJob(kind: unknown, params: unknown): JobValidation {
  const kindResult = jobKindSchema.safeParse(kind);
  if (!kindResult.success) {
    return { ok: false, error: `unknown job kind: ${JSON.stringify(kind)}` };
  }

  const definition = JOB_CATALOG[kindResult.data];
  const paramResult = definition.params.safeParse(params ?? {});
  if (!paramResult.success) {
    const detail = paramResult.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    return { ok: false, error: `invalid parameters for ${definition.kind}: ${detail}` };
  }

  return {
    ok: true,
    kind: kindResult.data,
    definition,
    params: paramResult.data as Record<string, unknown>,
  };
}

/** Jobs that must not be queued without the operator confirming in the UI. */
export function requiresConfirmation(kind: JobKind): boolean {
  return JOB_CATALOG[kind].requiresConfirmation;
}

export function jobsByRisk(risk: RiskLevel): JobDefinition[] {
  return Object.values(JOB_CATALOG).filter((def) => def.risk === risk);
}
