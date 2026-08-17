'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import type { DeviceRow, DeviceRootRow, TelemetryRow } from '@hub/shared';
import { telemetrySnapshotSchema, type TelemetrySnapshot } from '@hub/shared';
import { useAuth } from '@/components/AuthProvider';
import { SignInCard } from '@/components/SignInCard';
import { TelemetryPanel } from '@/components/TelemetryPanel';
import { JobConsole } from '@/components/JobConsole';
import { MirrorBrowser } from '@/components/MirrorBrowser';
import { getSupabase } from '@/lib/supabase';
import { formatRelativeTime } from '@/lib/format';

type Tab = 'health' | 'jobs' | 'files';

export default function DevicePage() {
  const params = useParams<{ id: string }>();
  const deviceId = params?.id ?? '';
  const { session, loading } = useAuth();

  const [device, setDevice] = useState<DeviceRow | null>(null);
  const [roots, setRoots] = useState<DeviceRootRow[]>([]);
  const [snapshot, setSnapshot] = useState<TelemetrySnapshot | null>(null);
  const [snapshotAt, setSnapshotAt] = useState<string | null>(null);
  const [snapshotError, setSnapshotError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('health');

  const loadDevice = useCallback(async () => {
    if (!deviceId) return;
    const supabase = getSupabase();

    const [deviceResult, rootsResult, telemetryResult] = await Promise.all([
      supabase.from('devices').select('*').eq('id', deviceId).maybeSingle(),
      supabase.from('device_roots').select('*').eq('device_id', deviceId).order('label'),
      supabase
        .from('telemetry')
        .select('*')
        .eq('device_id', deviceId)
        .order('captured_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (deviceResult.error) {
      setError(deviceResult.error.message);
      return;
    }
    setDevice(deviceResult.data);
    setError(deviceResult.data ? null : 'Device not found, or it belongs to another account.');

    if (!rootsResult.error) setRoots(rootsResult.data ?? []);

    const row = telemetryResult.data as TelemetryRow | null;
    if (row) {
      // The agent validates before writing, but a snapshot from an older agent
      // version can still be in the table. Parsing here means a schema change
      // shows a clear message instead of crashing the panel on a missing field.
      const parsed = telemetrySnapshotSchema.safeParse(row.snapshot);
      if (parsed.success) {
        setSnapshot(parsed.data);
        setSnapshotAt(row.captured_at);
        setSnapshotError(null);
      } else {
        setSnapshot(null);
        setSnapshotError('The most recent snapshot does not match this app version’s schema.');
      }
    }
  }, [deviceId]);

  useEffect(() => {
    if (!session || !deviceId) return;

    void loadDevice();

    const supabase = getSupabase();
    const channel = supabase
      .channel(`device-${deviceId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'devices', filter: `id=eq.${deviceId}` },
        () => void loadDevice(),
      )
      .subscribe();

    // Telemetry arrives on the agent's interval; realtime is not enabled for
    // that table to keep the free-tier message budget for job dispatch.
    const poll = setInterval(() => void loadDevice(), 30_000);

    return () => {
      void supabase.removeChannel(channel);
      clearInterval(poll);
    };
  }, [session, deviceId, loadDevice]);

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
      <Link href="/" className="text-sm text-ink-muted underline underline-offset-4">
        ← All devices
      </Link>

      {error ? (
        <p role="alert" className="mt-4 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
          {error}
        </p>
      ) : null}

      {device ? (
        <>
          <header className="mb-5 mt-3">
            <h1 className="text-xl font-semibold">{device.name}</h1>
            <p className="text-sm text-ink-muted">
              Last seen {formatRelativeTime(device.last_seen_at)} · agent {device.agent_version ?? 'unknown'}
            </p>
          </header>

          <nav className="mb-5 flex gap-1 rounded-lg bg-surface-sunken p-1" role="tablist">
            {(
              [
                ['health', 'Health'],
                ['jobs', 'Jobs'],
                ['files', 'Files'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={`flex-1 rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
                  tab === key ? 'bg-surface-raised text-ink shadow-sm' : 'text-ink-muted hover:text-ink'
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          {tab === 'health' ? (
            <TelemetryPanel
              snapshot={snapshot}
              capturedAt={snapshotAt}
              schemaError={snapshotError}
              capabilities={device.capabilities}
            />
          ) : null}

          {tab === 'jobs' ? (
            <JobConsole deviceId={device.id} roots={roots} capabilities={device.capabilities} />
          ) : null}

          {tab === 'files' ? <MirrorBrowser deviceId={device.id} roots={roots} /> : null}
        </>
      ) : null}
    </main>
  );
}
