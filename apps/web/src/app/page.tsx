'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import type { DeviceRow } from '@hub/shared';
import { useAuth } from '@/components/AuthProvider';
import { SignInCard } from '@/components/SignInCard';
import { ClientDiagnostics } from '@/components/ClientDiagnostics';
import { getSupabase } from '@/lib/supabase';
import { formatRelativeTime } from '@/lib/format';

/**
 * A device counts as online when the agent said so recently. The database also
 * has reap_stale_devices for this, but the UI applies the same window locally
 * so a machine that stopped reporting is visibly stale straight away rather
 * than whenever something next calls the reaper.
 */
const STALE_AFTER_MS = 5 * 60 * 1000;

function isStale(device: DeviceRow): boolean {
  if (!device.last_seen_at) return true;
  return Date.now() - new Date(device.last_seen_at).getTime() > STALE_AFTER_MS;
}

export default function HomePage() {
  const { session, loading, configError, signOut } = useAuth();
  const [devices, setDevices] = useState<DeviceRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(true);

  const load = useCallback(async () => {
    try {
      const { data, error: queryError } = await getSupabase()
        .from('devices')
        .select('*')
        .order('name');

      if (queryError) setError(queryError.message);
      else {
        setDevices(data ?? []);
        setError(null);
      }
    } catch (caught) {
      setError(String(caught));
    } finally {
      setFetching(false);
    }
  }, []);

  useEffect(() => {
    if (!session) return;

    void load();

    const supabase = getSupabase();
    const channel = supabase
      .channel('devices-overview')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'devices' }, () => void load())
      .subscribe();

    // Last-seen times are relative ("2 min ago"), so the list has to re-render
    // on a timer even when no row changes.
    const ticker = setInterval(() => setDevices((current) => [...current]), 30_000);

    return () => {
      void supabase.removeChannel(channel);
      clearInterval(ticker);
    };
  }, [session, load]);

  if (configError) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md items-center justify-center p-6">
        <div className="card border-warn/40">
          <h1 className="font-semibold">Configuration needed</h1>
          <p className="mt-2 text-sm text-ink-muted">{configError}</p>
        </div>
      </main>
    );
  }

  if (loading) {
    return (
      <main className="flex min-h-dvh items-center justify-center p-6">
        <p className="text-sm text-ink-muted">Loading…</p>
      </main>
    );
  }

  if (!session) {
    return (
      <main className="flex min-h-dvh items-center justify-center p-6">
        <SignInCard />
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-3xl p-4 pb-16 sm:p-6">
      <header className="mb-6 flex items-baseline justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold">Devices</h1>
          <p className="text-sm text-ink-muted">{session.user.email}</p>
        </div>
        <button type="button" className="btn-ghost" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>

      {error ? (
        <p role="alert" className="mb-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {fetching ? (
        <p className="text-sm text-ink-muted">Loading devices…</p>
      ) : devices.length === 0 ? (
        <div className="card">
          <h2 className="font-medium">No devices yet</h2>
          <p className="mt-2 text-sm text-ink-muted">
            Start the agent on your Windows machine with the same account. It enrols itself on first run and
            will appear here within a few seconds.
          </p>
          <p className="mt-3 font-mono text-xs text-ink-faint">npm run dev:agent</p>
        </div>
      ) : (
        <ul className="space-y-3">
          {devices.map((device) => {
            const stale = isStale(device);
            return (
              <li key={device.id}>
                <Link
                  href={`/devices/${device.id}`}
                  className="card flex items-center justify-between gap-4 transition-colors hover:border-accent"
                >
                  <div className="min-w-0">
                    <p className="truncate font-medium">{device.name}</p>
                    <p className="text-sm text-ink-muted">
                      {device.platform} · agent {device.agent_version ?? 'unknown'}
                    </p>
                  </div>
                  <div className="shrink-0 text-right">
                    <span
                      className={`chip ${
                        stale ? 'bg-ink-faint/15 text-ink-muted' : 'bg-ok/15 text-ok'
                      }`}
                    >
                      <span
                        aria-hidden
                        className={`h-1.5 w-1.5 rounded-full ${stale ? 'bg-ink-faint' : 'bg-ok'}`}
                      />
                      {stale ? 'offline' : 'online'}
                    </span>
                    <p className="mt-1 text-xs text-ink-faint">{formatRelativeTime(device.last_seen_at)}</p>
                  </div>
                </Link>
              </li>
            );
          })}
        </ul>
      )}

      <ClientDiagnostics />
    </main>
  );
}
