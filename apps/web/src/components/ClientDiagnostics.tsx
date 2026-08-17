'use client';

import { useEffect, useState } from 'react';
import { IOS_UNAVAILABLE_METRICS } from '@hub/shared';
import { formatBytes } from '@/lib/format';

/**
 * What this phone can report about itself.
 *
 * This panel exists to be honest about a real platform limit rather than to
 * work around it. iOS Safari exposes no Battery Status API (Apple removed it
 * as a fingerprinting vector), no thermal state, and no CPU counters. There is
 * no permission to request and no polyfill that recovers them — a PWA charting
 * "iPhone battery health" would be charting a fabrication.
 *
 * So the panel shows only what the browser genuinely returns, and names the
 * metrics it cannot get instead of leaving suggestive blanks. The Windows side
 * has real sensors and is where the substantive telemetry lives.
 */

interface ClientInfo {
  platform: string | null;
  hardwareConcurrency: number | null;
  deviceMemoryGb: number | null;
  connectionType: string | null;
  downlinkMbps: number | null;
  storageQuotaBytes: number | null;
  storageUsageBytes: number | null;
  standalone: boolean;
  screen: { width: number; height: number; pixelRatio: number };
  isIos: boolean;
}

export function ClientDiagnostics() {
  const [info, setInfo] = useState<ClientInfo | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    // These live behind vendor-specific, non-standard properties.
    const nav = navigator as Navigator & {
      deviceMemory?: number;
      connection?: { effectiveType?: string; downlink?: number };
      standalone?: boolean;
    };

    const isIos =
      /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      // iPadOS 13+ reports a desktop UA; touch points disambiguate it.
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

    const base: ClientInfo = {
      platform: navigator.platform || null,
      hardwareConcurrency: navigator.hardwareConcurrency ?? null,
      deviceMemoryGb: nav.deviceMemory ?? null,
      connectionType: nav.connection?.effectiveType ?? null,
      downlinkMbps: nav.connection?.downlink ?? null,
      storageQuotaBytes: null,
      storageUsageBytes: null,
      standalone:
        nav.standalone === true || window.matchMedia('(display-mode: standalone)').matches,
      screen: {
        width: window.screen.width,
        height: window.screen.height,
        pixelRatio: window.devicePixelRatio,
      },
      isIos,
    };

    setInfo(base);

    // Storage estimate is one of the few genuinely useful numbers iOS provides.
    if (navigator.storage?.estimate) {
      void navigator.storage
        .estimate()
        .then((estimate) =>
          setInfo((current) =>
            current
              ? {
                  ...current,
                  storageQuotaBytes: estimate.quota ?? null,
                  storageUsageBytes: estimate.usage ?? null,
                }
              : current,
          ),
        )
        .catch(() => undefined);
    }
  }, []);

  if (!info) return null;

  return (
    <section className="mt-8">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center justify-between rounded-lg px-1 py-2 text-left text-sm font-medium text-ink-muted hover:text-ink"
        aria-expanded={open}
      >
        <span>This device{info.standalone ? ' · installed' : ''}</span>
        <span aria-hidden className="text-xs">
          {open ? '▲' : '▼'}
        </span>
      </button>

      {open ? (
        <div className="card mt-2 space-y-4">
          <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm">
            <Stat label="Platform" value={info.platform ?? '—'} />
            <Stat
              label="Logical cores"
              value={info.hardwareConcurrency !== null ? String(info.hardwareConcurrency) : '—'}
            />
            <Stat
              label="Device memory"
              value={info.deviceMemoryGb !== null ? `${info.deviceMemoryGb} GB` : 'not reported'}
            />
            <Stat label="Connection" value={info.connectionType ?? 'not reported'} />
            <Stat label="Storage used" value={formatBytes(info.storageUsageBytes)} />
            <Stat label="Storage quota" value={formatBytes(info.storageQuotaBytes)} />
            <Stat
              label="Screen"
              value={`${info.screen.width}×${info.screen.height} @${info.screen.pixelRatio}x`}
            />
            <Stat label="Installed" value={info.standalone ? 'yes' : 'no'} />
          </dl>

          {info.isIos ? (
            <div className="rounded-lg border border-edge bg-surface-sunken p-3">
              <p className="text-sm font-medium">Not measurable from a browser on iOS</p>
              <ul className="mt-2 space-y-1 text-sm text-ink-muted">
                {IOS_UNAVAILABLE_METRICS.map((metric) => (
                  <li key={metric} className="flex gap-2">
                    <span aria-hidden className="text-ink-faint">
                      ·
                    </span>
                    <span>{metric}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-ink-faint">
                Safari exposes no API for these — Apple removed the Battery Status API for fingerprinting
                reasons and never shipped a thermal one. No web app can read them, so Hub shows nothing here
                rather than an estimate. Your iPhone&apos;s real battery health is in Settings → Battery →
                Battery Health.
              </p>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wide text-ink-faint">{label}</dt>
      <dd className="mt-0.5 font-medium">{value}</dd>
    </div>
  );
}
