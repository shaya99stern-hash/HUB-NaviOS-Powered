import type { JobKind, JobStatus } from './jobs.js';
import type { MirrorState } from './mirror.js';

/**
 * Hand-maintained mirror of supabase/migrations. Regenerate with
 * `npx supabase gen types typescript` once you have a project linked; this
 * version exists so the repo typechecks before anyone provisions a database.
 */

export type Json = string | number | boolean | null | { [key: string]: Json | undefined } | Json[];

/**
 * Row shapes below are `type` aliases, not `interface` declarations, and must
 * stay that way.
 *
 * postgrest-js constrains each table to `Row: Record<string, unknown>`. A type
 * alias for an object literal gets an implicit index signature and satisfies
 * that; an interface does not, and TypeScript rejects it. The failure is
 * quiet and confusing: the schema silently stops matching `GenericSchema`, and
 * every `.insert()` / `.update()` / `.rpc()` call resolves its argument type to
 * `never` while `.select()` keeps working.
 */

export type DevicePlatform = 'windows' | 'ios' | 'android' | 'other';
export type DeviceStatus = 'online' | 'offline' | 'unenrolled';
export type EventLevel = 'debug' | 'info' | 'warn' | 'error';

export type DeviceRow = {
  id: string;
  owner_id: string;
  name: string;
  platform: DevicePlatform;
  agent_version: string | null;
  status: DeviceStatus;
  last_seen_at: string | null;
  enrolled_at: string;
  /** Agent-reported feature flags: elevation available, roots configured, etc. */
  capabilities: Json;
  created_at: string;
}

export type DeviceRootRow = {
  id: string;
  device_id: string;
  owner_id: string;
  /** Matches `rootId` in the job catalog. The absolute path stays on the desktop. */
  root_id: string;
  label: string;
  mirror_enabled: boolean;
  read_only: boolean;
  created_at: string;
}

export type JobRow = {
  id: string;
  device_id: string;
  owner_id: string;
  kind: JobKind;
  params: Json;
  status: JobStatus;
  priority: number;
  attempts: number;
  max_attempts: number;
  /** Set by the UI for jobs the catalog marks as needing confirmation. */
  confirmed: boolean;
  requested_at: string;
  claimed_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  expires_at: string;
  result: Json;
  error: string | null;
  /** Trimmed stdout/stderr tail, for debugging a failure from the phone. */
  log_tail: string | null;
}

export type TelemetryRow = {
  id: string;
  device_id: string;
  owner_id: string;
  captured_at: string;
  snapshot: Json;
  created_at: string;
}

export type MirrorEntryRow = {
  id: string;
  device_id: string;
  owner_id: string;
  root_id: string;
  path: string;
  size_bytes: number;
  sha256: string | null;
  synced_sha256: string | null;
  local_modified_at: string | null;
  remote_modified_at: string | null;
  state: MirrorState;
  storage_key: string | null;
  updated_at: string;
}

export type EventRow = {
  id: string;
  device_id: string | null;
  owner_id: string;
  level: EventLevel;
  source: string;
  message: string;
  data: Json;
  created_at: string;
}

/**
 * postgrest-js requires a `Relationships` member on every table; without it the
 * schema fails its generic constraint and every query silently resolves to
 * `never`. Foreign keys are declared in SQL and not needed for the embedded
 * selects this app makes, so the list is empty.
 */
type Table<Row, Insert = Partial<Row>, Update = Partial<Row>> = {
  Row: Row;
  Insert: Insert;
  Update: Update;
  Relationships: [];
};

export type Database = {
  public: {
    Tables: {
      devices: Table<DeviceRow>;
      device_roots: Table<DeviceRootRow>;
      jobs: Table<JobRow>;
      telemetry: Table<TelemetryRow>;
      mirror_entries: Table<MirrorEntryRow>;
      events: Table<EventRow>;
    };
    Views: Record<string, never>;
    Functions: {
      claim_next_job: {
        Args: { p_device_id: string };
        Returns: JobRow[];
      };
      touch_device: {
        Args: { p_device_id: string; p_agent_version: string };
        Returns: undefined;
      };
    };
    Enums: {
      device_platform: DevicePlatform;
      device_status: DeviceStatus;
      job_status: JobStatus;
      mirror_state: MirrorState;
      event_level: EventLevel;
    };
  };
}

/** Storage bucket holding mirrored files. Private; access is via signed URLs. */
export const MIRROR_BUCKET = 'device-mirror';
