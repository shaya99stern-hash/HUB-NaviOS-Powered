export const metadata = { title: 'Offline — Hub' };

export default function OfflinePage() {
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-center justify-center p-6 text-center">
      <h1 className="text-lg font-semibold">You are offline</h1>
      <p className="mt-2 text-sm text-ink-muted">
        Hub does not cache device data. Telemetry, job status, and file state are only shown when they can be
        read live, so nothing here goes stale without saying so.
      </p>
      <p className="mt-4 text-sm text-ink-faint">Reconnect and the app will pick up where it left off.</p>
    </main>
  );
}
