'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  MIRROR_BUCKET,
  actionForState,
  type DeviceRootRow,
  type Json,
  type MirrorEntryRow,
  type MirrorState,
} from '@hub/shared';
import { getSupabase } from '@/lib/supabase';
import { formatBytes, formatRelativeTime } from '@/lib/format';

/**
 * Browse mirrored files and resolve conflicts.
 *
 * Deletes are never propagated automatically — `actionForState` returns
 * 'manual' for both delete directions — so a file removed on one side is
 * surfaced here for a decision rather than being erased on the other. Conflicts
 * work the same way: the agent has already preserved the local copy under a
 * conflict name, and this view is where a winner gets chosen.
 */

interface Props {
  deviceId: string;
  roots: DeviceRootRow[];
}

const STATE_LABEL: Record<MirrorState, string> = {
  synced: 'Synced',
  local_ahead: 'Local is newer',
  remote_ahead: 'Cloud is newer',
  conflict: 'Conflict',
  local_only: 'Desktop only',
  remote_only: 'Cloud only',
  deleted_local: 'Deleted on desktop',
  deleted_remote: 'Deleted in cloud',
};

const STATE_TONE: Record<MirrorState, string> = {
  synced: 'bg-ok/15 text-ok',
  local_ahead: 'bg-accent/15 text-accent',
  remote_ahead: 'bg-accent/15 text-accent',
  conflict: 'bg-danger/15 text-danger',
  local_only: 'bg-ink-faint/15 text-ink-muted',
  remote_only: 'bg-ink-faint/15 text-ink-muted',
  deleted_local: 'bg-warn/15 text-warn',
  deleted_remote: 'bg-warn/15 text-warn',
};

export function MirrorBrowser({ deviceId, roots }: Props) {
  const mirrored = useMemo(() => roots.filter((root) => root.mirror_enabled), [roots]);
  const [rootId, setRootId] = useState<string>('');
  const [entries, setEntries] = useState<MirrorEntryRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);

  useEffect(() => {
    if (!rootId && mirrored.length > 0) setRootId(mirrored[0]!.root_id);
  }, [mirrored, rootId]);

  const load = useCallback(async () => {
    if (!rootId) return;
    setLoading(true);

    const { data, error: queryError } = await getSupabase()
      .from('mirror_entries')
      .select('*')
      .eq('device_id', deviceId)
      .eq('root_id', rootId)
      .order('path')
      .limit(500);

    if (queryError) setError(queryError.message);
    else {
      setEntries(data ?? []);
      setError(null);
    }
    setLoading(false);
  }, [deviceId, rootId]);

  useEffect(() => {
    void load();

    const supabase = getSupabase();
    const channel = supabase
      .channel(`mirror-${deviceId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'mirror_entries', filter: `device_id=eq.${deviceId}` },
        () => void load(),
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [deviceId, load]);

  async function queueTransfer(entry: MirrorEntryRow, kind: 'mirror.push' | 'mirror.pull') {
    setPending(entry.id);
    setError(null);

    const { error: insertError } = await getSupabase()
      .from('jobs')
      .insert({
        device_id: deviceId,
        kind,
        params: { rootId: entry.root_id, path: entry.path } as Json,
        status: 'queued',
        expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      });

    if (insertError) setError(insertError.message);
    setPending(null);
  }

  async function download(entry: MirrorEntryRow) {
    if (!entry.storage_key) return;
    setPending(entry.id);
    setError(null);

    // A signed URL keeps the bucket private; the link is valid for a minute,
    // which is enough to start a download and short enough not to be a
    // credential if it leaks into a log.
    const { data, error: signError } = await getSupabase()
      .storage.from(MIRROR_BUCKET)
      .createSignedUrl(entry.storage_key, 60);

    if (signError || !data) setError(signError?.message ?? 'Could not create a download link.');
    else window.open(data.signedUrl, '_blank', 'noopener,noreferrer');

    setPending(null);
  }

  if (mirrored.length === 0) {
    return (
      <div className="card">
        <p className="font-medium">No mirrored roots</p>
        <p className="mt-2 text-sm text-ink-muted">
          Set <code className="font-mono text-xs">&quot;mirror&quot;: true</code> on a root in the agent&apos;s
          hub.config.json and restart it.
        </p>
      </div>
    );
  }

  const conflicts = entries.filter((entry) => entry.state === 'conflict');

  return (
    <div className="space-y-4">
      <div>
        <label htmlFor="mirror-root" className="mb-1 block text-sm font-medium">
          Root
        </label>
        <select
          id="mirror-root"
          className="field"
          value={rootId}
          onChange={(event) => setRootId(event.target.value)}
        >
          {mirrored.map((root) => (
            <option key={root.id} value={root.root_id}>
              {root.label}
            </option>
          ))}
        </select>
      </div>

      {error ? (
        <p role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {conflicts.length > 0 ? (
        <div className="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm">
          {conflicts.length} file{conflicts.length === 1 ? '' : 's'} changed on both sides. The desktop copy
          was saved alongside the original with a conflict suffix, so nothing has been lost — choose which
          version to keep.
        </div>
      ) : null}

      {loading && entries.length === 0 ? (
        <p className="text-sm text-ink-muted">Loading…</p>
      ) : entries.length === 0 ? (
        <div className="card">
          <p className="font-medium">Nothing indexed yet</p>
          <p className="mt-2 text-sm text-ink-muted">
            Run a <span className="font-medium">Scan</span> job against this root, or save a file inside it —
            the agent&apos;s watcher picks up changes automatically.
          </p>
        </div>
      ) : (
        <ul className="space-y-2">
          {entries.map((entry) => {
            const action = actionForState(entry.state, false);
            const busy = pending === entry.id;

            return (
              <li key={entry.id} className="card">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium">{entry.path}</p>
                    <p className="mt-0.5 text-xs text-ink-faint">
                      {formatBytes(entry.size_bytes)} · {formatRelativeTime(entry.updated_at)}
                    </p>
                  </div>
                  <span className={`chip shrink-0 ${STATE_TONE[entry.state]}`}>
                    {STATE_LABEL[entry.state]}
                  </span>
                </div>

                <div className="mt-3 flex flex-wrap gap-2">
                  {entry.storage_key ? (
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busy}
                      onClick={() => void download(entry)}
                    >
                      Download
                    </button>
                  ) : null}

                  {action === 'upload' || entry.state === 'conflict' ? (
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busy}
                      onClick={() => void queueTransfer(entry, 'mirror.push')}
                    >
                      Keep desktop copy
                    </button>
                  ) : null}

                  {action === 'download' || entry.state === 'conflict' ? (
                    <button
                      type="button"
                      className="btn-ghost"
                      disabled={busy}
                      onClick={() => void queueTransfer(entry, 'mirror.pull')}
                    >
                      Keep cloud copy
                    </button>
                  ) : null}

                  {action === 'manual' && entry.state !== 'conflict' ? (
                    <p className="text-xs text-ink-faint">
                      Deleted on one side. Nothing is removed automatically — use the buttons above to
                      re-sync, or delete it on the other side yourself.
                    </p>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
