import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import type { HubClient } from './supabase.js';
import { withRetry } from './supabase.js';
import type { Json } from '@hub/shared';
import type { AgentConfig } from './config.js';
import { runScript } from './powershell.js';
import { log, describeError } from './logger.js';

/** Device identity, enrolment, capability reporting, and heartbeat. */

const DEVICE_FILE = 'device.json';

export interface DeviceIdentity {
  deviceId: string;
  deviceName: string;
}

interface StoredDevice {
  deviceId: string;
  deviceName: string;
  enrolledAt: string;
}

function deviceFilePath(stateDir: string): string {
  return join(stateDir, DEVICE_FILE);
}

function readStoredDevice(stateDir: string): StoredDevice | null {
  const file = deviceFilePath(stateDir);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as StoredDevice;
  } catch (error) {
    log.warn('device state file unreadable; will re-enrol', { error: describeError(error) });
    return null;
  }
}

function writeStoredDevice(stateDir: string, device: StoredDevice): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(deviceFilePath(stateDir), JSON.stringify(device, null, 2), 'utf8');
}

export interface AgentCapabilities {
  elevated: boolean;
  powerShellVersion: string | null;
  osCaption: string | null;
  features: Record<string, boolean>;
  probeError?: string;
}

/**
 * Ask the host what it supports.
 *
 * A probe failure is not fatal: the agent still runs, reporting no elevation
 * and no optional features, and individual jobs fail with their own specific
 * errors. Refusing to start because one diagnostic did not run would be worse.
 */
export async function probeCapabilities(): Promise<AgentCapabilities> {
  try {
    const result = await runScript({
      scriptName: 'Get-AgentCapabilities.ps1',
      args: [],
      timeoutMs: 30_000,
    });

    if (!result.ok || result.parsed === null) {
      return {
        elevated: false,
        powerShellVersion: null,
        osCaption: null,
        features: {},
        probeError: result.parseError ?? result.stderr.slice(0, 500) ?? 'capability probe failed',
      };
    }

    const parsed = result.parsed as {
      elevated?: boolean;
      powerShellVersion?: string;
      osCaption?: string;
      features?: Record<string, boolean>;
    };

    return {
      elevated: parsed.elevated === true,
      powerShellVersion: parsed.powerShellVersion ?? null,
      osCaption: parsed.osCaption ?? null,
      features: parsed.features ?? {},
    };
  } catch (error) {
    return {
      elevated: false,
      powerShellVersion: null,
      osCaption: null,
      features: {},
      probeError: describeError(error),
    };
  }
}

/**
 * Find or create this machine's device row.
 *
 * The stored id is verified against the database on every start rather than
 * trusted: the row may have been deleted from the UI, or the state directory
 * copied to another machine.
 */
export async function ensureDevice(
  client: HubClient,
  config: AgentConfig,
  stateDir: string,
): Promise<DeviceIdentity> {
  const stored = readStoredDevice(stateDir);
  const deviceName = config.deviceName || hostname();

  if (stored?.deviceId) {
    const { data, error } = await client
      .from('devices')
      .select('id, name')
      .eq('id', stored.deviceId)
      .maybeSingle();

    if (error) throw new Error(`device lookup failed: ${error.message}`);

    if (data) {
      log.info('using enrolled device', { deviceId: data.id, name: data.name });
      return { deviceId: data.id, deviceName: data.name };
    }

    log.warn('stored device no longer exists; re-enrolling', { deviceId: stored.deviceId });
  }

  // Names are unique per owner, so a re-enrolment after losing the state
  // directory reattaches to the existing row instead of creating a duplicate.
  const existing = await client.from('devices').select('id, name').eq('name', deviceName).maybeSingle();

  if (existing.error) throw new Error(`device lookup by name failed: ${existing.error.message}`);

  if (existing.data) {
    writeStoredDevice(stateDir, {
      deviceId: existing.data.id,
      deviceName: existing.data.name,
      enrolledAt: new Date().toISOString(),
    });
    log.info('reattached to existing device row', { deviceId: existing.data.id });
    return { deviceId: existing.data.id, deviceName: existing.data.name };
  }

  const inserted = await client
    .from('devices')
    .insert({ name: deviceName, platform: 'windows', status: 'online' })
    .select('id, name')
    .single();

  if (inserted.error || !inserted.data) {
    throw new Error(`device enrolment failed: ${inserted.error?.message ?? 'no row returned'}`);
  }

  writeStoredDevice(stateDir, {
    deviceId: inserted.data.id,
    deviceName: inserted.data.name,
    enrolledAt: new Date().toISOString(),
  });

  log.info('enrolled new device', { deviceId: inserted.data.id, name: inserted.data.name });
  return { deviceId: inserted.data.id, deviceName: inserted.data.name };
}

/**
 * Publish the configured roots so the UI can offer them by name.
 *
 * Only the id, label, and flags are sent. The absolute path stays on this
 * machine — the control plane has no use for it and no business knowing it.
 */
export async function publishRoots(
  client: HubClient,
  deviceId: string,
  config: AgentConfig,
): Promise<void> {
  if (config.roots.length === 0) {
    log.warn('no roots configured; file and backup jobs will have nothing to target');
    return;
  }

  const rows = config.roots.map((root) => ({
    device_id: deviceId,
    root_id: root.id,
    label: root.label,
    mirror_enabled: root.mirror,
    read_only: root.readOnly,
  }));

  await withRetry('publish roots', async () => {
    const { error } = await client.from('device_roots').upsert(rows, { onConflict: 'device_id,root_id' });
    if (error) throw new Error(error.message);
  });

  // Roots removed from the config should stop being offered in the UI.
  const configured = config.roots.map((root) => root.id);
  const { error } = await client
    .from('device_roots')
    .delete()
    .eq('device_id', deviceId)
    .not('root_id', 'in', `(${configured.map((id) => `"${id}"`).join(',')})`);

  if (error) log.warn('could not prune removed roots', { error: error.message });

  log.info('published roots', { count: rows.length });
}

export async function updateCapabilities(
  client: HubClient,
  deviceId: string,
  capabilities: AgentCapabilities,
  agentVersion: string,
): Promise<void> {
  const { error } = await client
    .from('devices')
    .update({
      capabilities: capabilities as unknown as Json,
      agent_version: agentVersion,
      status: 'online',
      last_seen_at: new Date().toISOString(),
    })
    .eq('id', deviceId);

  if (error) log.warn('capability update failed', { error: error.message });
}

export async function heartbeat(client: HubClient, deviceId: string, agentVersion: string): Promise<void> {
  const { error } = await client.rpc('touch_device', {
    p_device_id: deviceId,
    p_agent_version: agentVersion,
  });
  if (error) log.warn('heartbeat failed', { error: error.message });
}

export async function markOffline(client: HubClient, deviceId: string): Promise<void> {
  const { error } = await client.from('devices').update({ status: 'offline' }).eq('id', deviceId);
  if (error) log.warn('could not mark device offline', { error: error.message });
}
