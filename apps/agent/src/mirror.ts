import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat, readFile, writeFile, mkdir, rename, unlink } from 'node:fs/promises';
import { dirname, relative, sep } from 'node:path';
import chokidar, { type FSWatcher } from 'chokidar';
import {
  MIRROR_BUCKET,
  buildStorageKey,
  conflictCopyName,
  resolveMirrorState,
  type JobRow,
  type MirrorEntryRow,
} from '@hub/shared';
import type { HubClient } from './supabase.js';
import type { RootResolver } from './roots.js';
import type { AgentConfig, RootConfig } from './config.js';
import { log, describeError } from './logger.js';

/**
 * Two-way file mirroring between local roots and Supabase Storage.
 *
 * Sync decisions are made on content hashes, not timestamps — see
 * resolveMirrorState in @hub/shared for why. When both sides changed since the
 * last sync, the local version is preserved under a conflict name before the
 * remote one is written, so neither copy is lost and the user picks a winner
 * afterwards. Silent last-write-wins is the behaviour that quietly eats work.
 */

/** Objects above the bucket's per-object limit can never upload. */
const MAX_OBJECT_BYTES = 50 * 1024 * 1024;

export async function hashFile(path: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('error', rejectPromise);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolvePromise(hash.digest('hex')));
  });
}

/** Storage keys always use forward slashes; Windows paths do not. */
function toPosix(path: string): string {
  return path.split(sep).join('/');
}

export interface MirrorServiceOptions {
  client: HubClient;
  deviceId: string;
  resolver: RootResolver;
  config: AgentConfig;
}

export class MirrorService {
  private readonly options: MirrorServiceOptions;
  private watcher: FSWatcher | null = null;
  private readonly pending = new Map<string, NodeJS.Timeout>();

  constructor(options: MirrorServiceOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    const roots = this.options.resolver.mirrored();
    if (roots.length === 0) {
      log.info('no roots have mirroring enabled; watcher not started');
      return;
    }

    const paths = roots.map((root) => root.path);

    this.watcher = chokidar.watch(paths, {
      ignoreInitial: false,
      // Junctions and symlinks are not followed: a link pointing at C:\ would
      // otherwise pull the system volume into the mirror, and a cycle would
      // make the walk non-terminating.
      followSymlinks: false,
      // awaitWriteFinish keeps a file that is still being written from being
      // hashed and uploaded half-complete.
      awaitWriteFinish: { stabilityThreshold: this.options.config.mirrorDebounceMs, pollInterval: 200 },
      ignored: ['**/node_modules/**', '**/.git/**', '**/*.tmp', '**/~$*'],
    });

    this.watcher
      .on('add', (path) => this.schedule(path))
      .on('change', (path) => this.schedule(path))
      .on('unlink', (path) => this.scheduleDelete(path))
      .on('error', (error) => log.warn('mirror watcher error', { error: describeError(error) }));

    log.info('mirror watcher started', { roots: roots.map((r) => r.id) });
  }

  async stop(): Promise<void> {
    for (const timer of this.pending.values()) clearTimeout(timer);
    this.pending.clear();
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
  }

  /** Which configured root contains this absolute path, if any. */
  private rootFor(absolutePath: string): RootConfig | null {
    for (const root of this.options.resolver.mirrored()) {
      const rel = relative(root.path, absolutePath);
      if (!rel.startsWith('..') && !rel.includes(`..${sep}`)) return root;
    }
    return null;
  }

  /**
   * Coalesce bursts of events for the same path.
   *
   * Editors write, rename, and touch a file several times when saving once;
   * without this each save would produce several uploads.
   */
  private schedule(absolutePath: string): void {
    const existing = this.pending.get(absolutePath);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.pending.delete(absolutePath);
      void this.indexLocal(absolutePath).catch((error) =>
        log.warn('mirror index failed', { path: absolutePath, error: describeError(error) }),
      );
    }, this.options.config.mirrorDebounceMs);

    timer.unref?.();
    this.pending.set(absolutePath, timer);
  }

  private scheduleDelete(absolutePath: string): void {
    const existing = this.pending.get(absolutePath);
    if (existing) clearTimeout(existing);

    const timer = setTimeout(() => {
      this.pending.delete(absolutePath);
      void this.markLocalDeleted(absolutePath).catch((error) =>
        log.warn('mirror delete bookkeeping failed', { path: absolutePath, error: describeError(error) }),
      );
    }, this.options.config.mirrorDebounceMs);

    timer.unref?.();
    this.pending.set(absolutePath, timer);
  }

  private async loadEntry(rootId: string, path: string): Promise<MirrorEntryRow | null> {
    const { data, error } = await this.options.client
      .from('mirror_entries')
      .select('*')
      .eq('device_id', this.options.deviceId)
      .eq('root_id', rootId)
      .eq('path', path)
      .maybeSingle();

    if (error) {
      log.warn('mirror entry lookup failed', { rootId, path, error: error.message });
      return null;
    }
    return data;
  }

  /** Record the current local state of a file and recompute its sync state. */
  private async indexLocal(absolutePath: string): Promise<void> {
    const root = this.rootFor(absolutePath);
    if (!root) return;

    const relativePath = toPosix(relative(root.path, absolutePath));
    if (relativePath.length === 0) return;

    let stats;
    try {
      stats = await stat(absolutePath);
    } catch {
      // Deleted between the event firing and this running.
      return;
    }
    if (!stats.isFile()) return;

    if (stats.size > MAX_OBJECT_BYTES) {
      log.debug('file exceeds storage object limit; not mirrored', { path: relativePath, size: stats.size });
      return;
    }

    const localHash = await hashFile(absolutePath);
    const existing = await this.loadEntry(root.id, relativePath);

    const state = resolveMirrorState({
      localSha256: localHash,
      remoteSha256: existing?.sha256 ?? null,
      syncedSha256: existing?.synced_sha256 ?? null,
    });

    const { error } = await this.options.client.from('mirror_entries').upsert(
      {
        device_id: this.options.deviceId,
        root_id: root.id,
        path: relativePath,
        size_bytes: stats.size,
        sha256: localHash,
        synced_sha256: existing?.synced_sha256 ?? null,
        local_modified_at: stats.mtime.toISOString(),
        remote_modified_at: existing?.remote_modified_at ?? null,
        state,
        storage_key: buildStorageKey(this.options.deviceId, root.id, relativePath),
      },
      { onConflict: 'device_id,root_id,path' },
    );

    if (error) {
      log.warn('mirror entry upsert failed', { path: relativePath, error: error.message });
      return;
    }

    // Read-only roots are indexed so the UI can browse them, but never
    // uploaded automatically.
    if (state === 'local_ahead' || state === 'local_only') {
      await this.upload(root, relativePath, absolutePath, localHash, stats.size);
    }
  }

  private async markLocalDeleted(absolutePath: string): Promise<void> {
    const root = this.rootFor(absolutePath);
    if (!root) return;

    const relativePath = toPosix(relative(root.path, absolutePath));
    const existing = await this.loadEntry(root.id, relativePath);
    if (!existing) return;

    const state = resolveMirrorState({
      localSha256: null,
      remoteSha256: existing.sha256,
      syncedSha256: existing.synced_sha256,
    });

    // Deleting the cloud copy is never done automatically. A local delete can
    // come from a failing disk, a sync bug, or a mistake, and the remote copy
    // may be the only one left.
    const { error } = await this.options.client
      .from('mirror_entries')
      .update({ state, local_modified_at: null })
      .eq('id', existing.id);

    if (error) log.warn('could not record local deletion', { path: relativePath, error: error.message });
  }

  private async upload(
    root: RootConfig,
    relativePath: string,
    absolutePath: string,
    hash: string,
    size: number,
  ): Promise<void> {
    const key = buildStorageKey(this.options.deviceId, root.id, relativePath);

    try {
      const body = await readFile(absolutePath);
      const { error } = await this.options.client.storage
        .from(MIRROR_BUCKET)
        .upload(key, body, { upsert: true, contentType: 'application/octet-stream' });

      if (error) {
        log.warn('upload failed', { path: relativePath, error: error.message });
        return;
      }

      const now = new Date().toISOString();
      await this.options.client
        .from('mirror_entries')
        .update({
          // synced_sha256 is the baseline future comparisons are made against,
          // so it is only advanced once the bytes are actually in storage.
          synced_sha256: hash,
          sha256: hash,
          remote_modified_at: now,
          size_bytes: size,
          state: 'synced',
          storage_key: key,
        })
        .eq('device_id', this.options.deviceId)
        .eq('root_id', root.id)
        .eq('path', relativePath);

      log.debug('uploaded', { path: relativePath, bytes: size });
    } catch (error) {
      log.warn('upload threw', { path: relativePath, error: describeError(error) });
    }
  }

  // -------------------------------------------------------------------------
  // Native job handlers
  // -------------------------------------------------------------------------

  handlePush = async (_job: JobRow, params: Record<string, unknown>): Promise<unknown> => {
    const rootId = params['rootId'] as string;
    const path = params['path'] as string;

    const resolved = await this.options.resolver.resolve(rootId, path);
    const stats = await stat(resolved.absolutePath);
    if (!stats.isFile()) throw new Error(`${path} is not a file`);
    if (stats.size > MAX_OBJECT_BYTES) {
      throw new Error(`${path} is ${stats.size} bytes, above the ${MAX_OBJECT_BYTES} byte object limit`);
    }

    const hash = await hashFile(resolved.absolutePath);

    const expected = params['expectedSha256'] as string | undefined;
    if (expected && expected !== hash) {
      throw new Error('local file changed since the UI last read it; re-check and retry');
    }

    const root = this.options.resolver.get(rootId);
    if (!root) throw new Error(`unknown root ${rootId}`);

    await this.upload(root, path, resolved.absolutePath, hash, stats.size);
    return { rootId, path, sha256: hash, sizeBytes: stats.size };
  };

  handlePull = async (_job: JobRow, params: Record<string, unknown>): Promise<unknown> => {
    const rootId = params['rootId'] as string;
    const path = params['path'] as string;

    const root = this.options.resolver.get(rootId);
    if (!root) throw new Error(`unknown root ${rootId}`);
    if (root.readOnly) throw new Error(`root "${rootId}" is read-only; refusing to write into it`);

    // allowMissing because a pull legitimately creates a file that is not
    // there yet; containment is still verified against the nearest existing
    // ancestor.
    const resolved = await this.options.resolver.resolve(rootId, path, {
      forWrite: true,
      allowMissing: true,
    });

    const key = buildStorageKey(this.options.deviceId, rootId, path);
    const { data, error } = await this.options.client.storage.from(MIRROR_BUCKET).download(key);
    if (error || !data) throw new Error(`download failed: ${error?.message ?? 'no data'}`);

    const buffer = Buffer.from(await data.arrayBuffer());
    const remoteHash = createHash('sha256').update(buffer).digest('hex');

    const entry = await this.loadEntry(rootId, path);

    let localHash: string | null = null;
    try {
      localHash = await hashFile(resolved.absolutePath);
    } catch {
      // Not present locally, which is the ordinary case for a pull.
    }

    const state = resolveMirrorState({
      localSha256: localHash,
      remoteSha256: remoteHash,
      syncedSha256: entry?.synced_sha256 ?? null,
    });

    let conflictPath: string | null = null;
    if (state === 'conflict' && localHash) {
      // Preserve the local version before overwriting it. Losing an edit
      // silently is the one failure this system must not have.
      conflictPath = conflictCopyName(path);
      const conflictResolved = await this.options.resolver.resolve(rootId, conflictPath, {
        forWrite: true,
        allowMissing: true,
      });
      await rename(resolved.absolutePath, conflictResolved.absolutePath);
      log.warn('conflict: local copy preserved', { path, conflictPath });
    }

    await mkdir(dirname(resolved.absolutePath), { recursive: true });

    // Write to a temporary file and rename into place so an interrupted
    // download cannot leave a truncated file where the real one was.
    const tempPath = `${resolved.absolutePath}.hub-partial`;
    try {
      await writeFile(tempPath, buffer);
      await rename(tempPath, resolved.absolutePath);
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }

    const now = new Date().toISOString();
    await this.options.client.from('mirror_entries').upsert(
      {
        device_id: this.options.deviceId,
        root_id: rootId,
        path,
        size_bytes: buffer.byteLength,
        sha256: remoteHash,
        synced_sha256: remoteHash,
        local_modified_at: now,
        remote_modified_at: entry?.remote_modified_at ?? now,
        state: 'synced',
        storage_key: key,
      },
      { onConflict: 'device_id,root_id,path' },
    );

    return {
      rootId,
      path,
      sha256: remoteHash,
      sizeBytes: buffer.byteLength,
      conflictCopy: conflictPath,
    };
  };
}
