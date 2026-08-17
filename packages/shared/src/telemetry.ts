import { z } from 'zod';

/**
 * Telemetry shapes shared by the agent (producer) and the PWA (consumer).
 *
 * A note on honesty in this schema: every nullable field here is nullable
 * because the data genuinely may not exist. Desktops have no battery. Many
 * consumer motherboards expose no usable ACPI thermal zone. SMART attributes
 * are frequently hidden behind a USB bridge. The UI renders "unavailable" for
 * these rather than substituting a plausible-looking number, so an empty
 * reading is never mistaken for a healthy one.
 */

export const cpuMetricsSchema = z.object({
  model: z.string(),
  physicalCores: z.number().int().nonnegative(),
  logicalCores: z.number().int().nonnegative(),
  /** Percentage 0-100, averaged across logical processors over the sample window. */
  loadPercent: z.number().min(0).max(100),
  clockMhz: z.number().nonnegative().nullable(),
  maxClockMhz: z.number().nonnegative().nullable(),
  /**
   * True when current clock sits materially below the rated maximum while the
   * machine is under load — the closest a userland process can get to
   * observing thermal or power throttling on Windows.
   */
  throttlingSuspected: z.boolean(),
});

export const memoryMetricsSchema = z.object({
  totalBytes: z.number().nonnegative(),
  availableBytes: z.number().nonnegative(),
  usedPercent: z.number().min(0).max(100),
  committedBytes: z.number().nonnegative().nullable(),
});

export const storageVolumeSchema = z.object({
  drive: z.string(),
  label: z.string().nullable(),
  fileSystem: z.string().nullable(),
  totalBytes: z.number().nonnegative(),
  freeBytes: z.number().nonnegative(),
  usedPercent: z.number().min(0).max(100),
  /** From Get-PhysicalDisk where available; null behind USB/RAID bridges. */
  healthStatus: z.enum(['Healthy', 'Warning', 'Unhealthy', 'Unknown']).default('Unknown'),
  mediaType: z.string().nullable(),
  temperatureCelsius: z.number().nullable(),
  wearPercent: z.number().min(0).max(100).nullable(),
});

export const batteryMetricsSchema = z.object({
  present: z.boolean(),
  chargePercent: z.number().min(0).max(100).nullable(),
  charging: z.boolean().nullable(),
  /** mWh. Both come from ACPI and are occasionally misreported by firmware. */
  designCapacityMwh: z.number().nonnegative().nullable(),
  fullChargeCapacityMwh: z.number().nonnegative().nullable(),
  /** 100 * (1 - fullCharge/design). Null when either capacity is unavailable. */
  wearPercent: z.number().min(0).max(100).nullable(),
  cycleCount: z.number().int().nonnegative().nullable(),
  estimatedRuntimeMinutes: z.number().int().nonnegative().nullable(),
});

export const thermalReadingSchema = z.object({
  zone: z.string(),
  celsius: z.number(),
  criticalCelsius: z.number().nullable(),
});

export const thermalMetricsSchema = z.object({
  /** Empty when the platform exposes no readable ACPI thermal zone. */
  readings: z.array(thermalReadingSchema),
  maxCelsius: z.number().nullable(),
  /** Set when a reading is within 5°C of its trip point. */
  nearCritical: z.boolean(),
});

export const networkInterfaceSchema = z.object({
  name: z.string(),
  macAddress: z.string().nullable(),
  linkSpeedBps: z.number().nonnegative().nullable(),
  status: z.string(),
  bytesSent: z.number().nonnegative().nullable(),
  bytesReceived: z.number().nonnegative().nullable(),
});

export const hostInfoSchema = z.object({
  hostname: z.string(),
  os: z.string(),
  osVersion: z.string(),
  architecture: z.string(),
  manufacturer: z.string().nullable(),
  model: z.string().nullable(),
  uptimeSeconds: z.number().nonnegative(),
});

export const telemetrySnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  capturedAt: z.string().datetime(),
  host: hostInfoSchema,
  cpu: cpuMetricsSchema,
  memory: memoryMetricsSchema,
  storage: z.array(storageVolumeSchema),
  battery: batteryMetricsSchema.nullable(),
  thermal: thermalMetricsSchema.nullable(),
  network: z.array(networkInterfaceSchema),
  /** Non-fatal problems hit while collecting, surfaced instead of swallowed. */
  collectionWarnings: z.array(z.string()).default([]),
});

export type CpuMetrics = z.infer<typeof cpuMetricsSchema>;
export type MemoryMetrics = z.infer<typeof memoryMetricsSchema>;
export type StorageVolume = z.infer<typeof storageVolumeSchema>;
export type BatteryMetrics = z.infer<typeof batteryMetricsSchema>;
export type ThermalMetrics = z.infer<typeof thermalMetricsSchema>;
export type NetworkInterface = z.infer<typeof networkInterfaceSchema>;
export type HostInfo = z.infer<typeof hostInfoSchema>;
export type TelemetrySnapshot = z.infer<typeof telemetrySnapshotSchema>;

/**
 * What the iPhone half can actually measure about itself.
 *
 * Deliberately small. iOS Safari exposes no Battery Status API (removed for
 * fingerprinting reasons), no thermal API, and no CPU counters. A PWA claiming
 * to chart iPhone battery health would be charting a guess, so this carries
 * only what the browser genuinely reports. Real iPhone battery health lives in
 * Settings > Battery and has no web-accessible equivalent.
 */
export const clientCapabilitySchema = z.object({
  schemaVersion: z.literal(1),
  capturedAt: z.string().datetime(),
  userAgent: z.string(),
  platform: z.string().nullable(),
  /** navigator.deviceMemory — Chromium only, absent on iOS Safari. */
  deviceMemoryGb: z.number().nullable(),
  hardwareConcurrency: z.number().int().nonnegative().nullable(),
  /** Network Information API — also Chromium-only. */
  connectionType: z.string().nullable(),
  downlinkMbps: z.number().nullable(),
  /** Storage Manager quota, which iOS does report. */
  storageQuotaBytes: z.number().nonnegative().nullable(),
  storageUsageBytes: z.number().nonnegative().nullable(),
  standalone: z.boolean(),
  screen: z.object({
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
    pixelRatio: z.number().positive(),
  }),
});

export type ClientCapability = z.infer<typeof clientCapabilitySchema>;

/** Fields iOS Safari cannot provide, so the UI can label them rather than blank them. */
export const IOS_UNAVAILABLE_METRICS = [
  'battery level and health',
  'thermal state',
  'CPU utilisation',
  'per-process memory',
] as const;
