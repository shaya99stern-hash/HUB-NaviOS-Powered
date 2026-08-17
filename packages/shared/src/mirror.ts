import { z } from 'zod';
import { relativePathSchema, rootIdSchema, sha256Schema } from './paths.js';

/**
 * Two-way file mirroring between a local Windows root and Supabase Storage.
 *
 * Sync direction is decided per file by comparing three facts: the hash the
 * cloud last recorded, the hash currently on disk, and the hash of the object
 * in storage. Timestamps are used only to break ties, never as the primary
 * signal — clock skew between a phone, a desktop, and Postgres is routine and
 * an mtime-driven mirror will happily delete real work because of it.
 */

export const MIRROR_STATES = [
  'synced',
  'local_ahead',
  'remote_ahead',
  'conflict',
  'local_only',
  'remote_only',
  'deleted_local',
  'deleted_remote',
] as const;
export type MirrorState = (typeof MIRROR_STATES)[number];

export const mirrorEntrySchema = z.object({
  rootId: rootIdSchema,
  path: relativePathSchema,
  sizeBytes: z.number().nonnegative(),
  sha256: sha256Schema.nullable(),
  /** Local filesystem mtime, ISO-8601. Tie-breaker only. */
  localModifiedAt: z.string().datetime().nullable(),
  remoteModifiedAt: z.string().datetime().nullable(),
  /** Hash recorded at the end of the last successful sync of this path. */
  syncedSha256: sha256Schema.nullable(),
  state: z.enum(MIRROR_STATES),
  storageKey: z.string().max(1024).nullable(),
});

export type MirrorEntry = z.infer<typeof mirrorEntrySchema>;

export interface MirrorComparison {
  localSha256: string | null;
  remoteSha256: string | null;
  syncedSha256: string | null;
  localModifiedAt?: string | null;
  remoteModifiedAt?: string | null;
}

/**
 * Decide what should happen to one path.
 *
 * Both sides changing since the last sync is reported as `conflict` rather than
 * resolved silently. The agent materialises conflicts as a sidecar copy so
 * neither version is lost, and the UI asks which one wins.
 */
export function resolveMirrorState(input: MirrorComparison): MirrorState {
  const { localSha256, remoteSha256, syncedSha256 } = input;

  if (localSha256 === null && remoteSha256 === null) {
    // Gone from both sides; nothing left to reconcile.
    return syncedSha256 === null ? 'synced' : 'deleted_local';
  }

  if (localSha256 !== null && remoteSha256 === null) {
    // Never uploaded, or deleted remotely after having been synced.
    return syncedSha256 === null ? 'local_only' : 'deleted_remote';
  }

  if (localSha256 === null && remoteSha256 !== null) {
    return syncedSha256 === null ? 'remote_only' : 'deleted_local';
  }

  if (localSha256 === remoteSha256) return 'synced';

  const localChanged = localSha256 !== syncedSha256;
  const remoteChanged = remoteSha256 !== syncedSha256;

  if (localChanged && remoteChanged) return 'conflict';
  if (localChanged) return 'local_ahead';
  if (remoteChanged) return 'remote_ahead';

  // Hashes differ but neither side moved from the recorded baseline: the
  // baseline itself is stale, so treat it as a conflict rather than guessing.
  return 'conflict';
}

/** The action a sync pass should take for a given state. */
export const MIRROR_ACTIONS = ['none', 'upload', 'download', 'delete_local', 'delete_remote', 'manual'] as const;
export type MirrorAction = (typeof MIRROR_ACTIONS)[number];

export function actionForState(state: MirrorState, allowDeletes: boolean): MirrorAction {
  switch (state) {
    case 'synced':
      return 'none';
    case 'local_ahead':
    case 'local_only':
      return 'upload';
    case 'remote_ahead':
    case 'remote_only':
      return 'download';
    case 'deleted_local':
      return allowDeletes ? 'delete_remote' : 'manual';
    case 'deleted_remote':
      return allowDeletes ? 'delete_local' : 'manual';
    case 'conflict':
      return 'manual';
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

/**
 * Supabase Storage object key for a mirrored file.
 *
 * Namespaced by device and root so two desktops mirroring the same logical
 * folder cannot overwrite each other, and so a storage-level policy can scope
 * access by path prefix.
 */
export function buildStorageKey(deviceId: string, rootId: string, path: string): string {
  const normalised = path.replace(/\\/g, '/').replace(/^\/+/, '');
  return `${deviceId}/${rootId}/${normalised}`;
}

/** Conflict sidecar name: `report.docx` -> `report (conflict 2026-08-17T10-30-00Z).docx`. */
export function conflictCopyName(path: string, at: Date = new Date()): string {
  const stamp = at.toISOString().replace(/[:.]/g, '-').replace(/-\d{3}Z$/, 'Z');
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const dir = slash === -1 ? '' : path.slice(0, slash + 1);
  const base = slash === -1 ? path : path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return `${dir}${base} (conflict ${stamp})`;
  return `${dir}${base.slice(0, dot)} (conflict ${stamp})${base.slice(dot)}`;
}
