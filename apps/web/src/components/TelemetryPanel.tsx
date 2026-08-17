'use client';

import type { Json, TelemetrySnapshot } from '@hub/shared';
import { formatBytes, formatDuration, formatPercent, formatRelativeTime } from '@/lib/format';

/**
 * Renders the latest snapshot from a Windows agent.
 *
 * Null is displayed as "unavailable" with the reason, never as zero. A desktop
 * with no battery, a board with no readable thermal zone, and a drive whose
 * SMART data is hidden behind a USB bridge all produce nulls here, and each of
 * them would read as a healthy measurement if rendered as 0.
 */

interface Props {
  snapshot: TelemetrySnapshot | null;
  capturedAt: string | null;
  schemaError: string | null;
  capabilities: Json;
}

export function TelemetryPanel({ snapshot, capturedAt, schemaError, capabilities }: Props) {
  const elevated = isElevated(capabilities);

  if (schemaError) {
    return (
      <div className="card border-warn/40">
        <p className="font-medium">Snapshot could not be read</p>
        <p className="mt-2 text-sm text-ink-muted">{schemaError}</p>
      </div>
    );
  }

  if (!snapshot) {
    return (
      <div className="card">
        <p className="font-medium">No telemetry yet</p>
        <p className="mt-2 text-sm text-ink-muted">
          The agent reports on its own interval — 60 seconds by default. If nothing appears, check that the
          agent process is running and has network access.
        </p>
      </div>
    );
  }

  const { cpu, memory, battery, thermal, storage, host } = snapshot;

  return (
    <div className="space-y-4">
      <p className="text-xs text-ink-faint">
        Captured {formatRelativeTime(capturedAt)} · {host.os} {host.osVersion} · up{' '}
        {formatDuration(host.uptimeSeconds)}
      </p>

      {!elevated ? (
        <div className="rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-sm">
          Agent is not elevated. Security audits and hardware jobs will be refused until it is restarted from
          an Administrator shell.
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2">
        <Metric
          title="CPU"
          value={formatPercent(cpu.loadPercent, 1)}
          detail={cpu.model}
          footer={
            cpu.clockMhz !== null && cpu.maxClockMhz !== null
              ? `${Math.round(cpu.clockMhz)} / ${Math.round(cpu.maxClockMhz)} MHz`
              : `${cpu.physicalCores} cores · ${cpu.logicalCores} threads`
          }
          bar={cpu.loadPercent}
          warn={cpu.throttlingSuspected}
          warnText="Clocking well below rated maximum under load — possible thermal or power throttling."
        />

        <Metric
          title="Memory"
          value={formatPercent(memory.usedPercent, 1)}
          detail={`${formatBytes(memory.totalBytes - memory.availableBytes)} of ${formatBytes(memory.totalBytes)}`}
          footer={`${formatBytes(memory.availableBytes)} available`}
          bar={memory.usedPercent}
        />

        {battery?.present ? (
          <Metric
            title="Battery"
            value={formatPercent(battery.chargePercent)}
            detail={battery.charging === null ? 'state unknown' : battery.charging ? 'charging' : 'discharging'}
            footer={
              battery.wearPercent !== null
                ? `${formatPercent(battery.wearPercent, 1)} wear${
                    battery.cycleCount !== null ? ` · ${battery.cycleCount} cycles` : ''
                  }`
                : 'wear unavailable — firmware did not report capacity'
            }
            bar={battery.chargePercent}
          />
        ) : (
          <Unavailable
            title="Battery"
            reason={battery === null ? 'No battery detected. Expected on a desktop.' : 'Battery reported as absent.'}
          />
        )}

        {thermal && thermal.readings.length > 0 ? (
          <Metric
            title="Temperature"
            value={thermal.maxCelsius !== null ? `${thermal.maxCelsius.toFixed(1)}°C` : '—'}
            detail={`${thermal.readings.length} zone${thermal.readings.length === 1 ? '' : 's'}`}
            footer={thermal.readings.map((reading) => reading.zone).join(', ')}
            warn={thermal.nearCritical}
            warnText="A thermal zone is within 5°C of its critical trip point."
          />
        ) : (
          <Unavailable
            title="Temperature"
            reason="No readable ACPI thermal zone. Most consumer desktops do not implement one; vendor tools read sensors over SMBus with a signed driver instead."
          />
        )}
      </div>

      {storage.length > 0 ? (
        <section className="card">
          <h2 className="mb-3 font-medium">Storage</h2>
          <ul className="space-y-3">
            {storage.map((volume) => (
              <li key={volume.drive}>
                <div className="flex items-baseline justify-between gap-3 text-sm">
                  <span className="font-medium">
                    {volume.drive} {volume.label ? <span className="text-ink-muted">{volume.label}</span> : null}
                  </span>
                  <span className="text-ink-muted">
                    {formatBytes(volume.freeBytes)} free of {formatBytes(volume.totalBytes)}
                  </span>
                </div>
                <Bar percent={volume.usedPercent} />
                <p className="mt-1 text-xs text-ink-faint">
                  {volume.healthStatus === 'Unknown'
                    ? 'SMART health not exposed by this controller'
                    : `Health: ${volume.healthStatus}`}
                  {volume.wearPercent !== null ? ` · ${formatPercent(volume.wearPercent, 1)} wear` : ''}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {snapshot.collectionWarnings.length > 0 ? (
        <details className="card">
          <summary className="cursor-pointer text-sm font-medium text-ink-muted">
            {snapshot.collectionWarnings.length} collection warning
            {snapshot.collectionWarnings.length === 1 ? '' : 's'}
          </summary>
          <ul className="mt-3 space-y-2 text-sm text-ink-muted">
            {snapshot.collectionWarnings.map((warning) => (
              <li key={warning} className="flex gap-2">
                <span aria-hidden className="text-ink-faint">
                  ·
                </span>
                <span>{warning}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

function isElevated(capabilities: Json): boolean {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return true;
  const value = (capabilities as Record<string, unknown>)['elevated'];
  // Absent means an older agent that did not report it; do not cry wolf.
  return value === undefined ? true : value === true;
}

function Bar({ percent }: { percent: number | null }) {
  if (percent === null) return null;
  const clamped = Math.min(100, Math.max(0, percent));
  const tone = clamped >= 90 ? 'bg-danger' : clamped >= 75 ? 'bg-warn' : 'bg-accent';

  return (
    <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-surface-sunken">
      <div className={`h-full rounded-full ${tone}`} style={{ width: `${clamped}%` }} />
    </div>
  );
}

interface MetricProps {
  title: string;
  value: string;
  detail?: string;
  footer?: string;
  bar?: number | null;
  warn?: boolean;
  warnText?: string;
}

function Metric({ title, value, detail, footer, bar, warn, warnText }: MetricProps) {
  return (
    <div className="card">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-medium text-ink-muted">{title}</h2>
        <p className="text-lg font-semibold tabular-nums">{value}</p>
      </div>
      {detail ? <p className="mt-1 truncate text-sm text-ink-muted">{detail}</p> : null}
      {bar !== undefined ? <Bar percent={bar ?? null} /> : null}
      {footer ? <p className="mt-1.5 text-xs text-ink-faint">{footer}</p> : null}
      {warn && warnText ? <p className="mt-2 text-xs text-warn">{warnText}</p> : null}
    </div>
  );
}

function Unavailable({ title, reason }: { title: string; reason: string }) {
  return (
    <div className="card">
      <div className="flex items-baseline justify-between">
        <h2 className="text-sm font-medium text-ink-muted">{title}</h2>
        <p className="text-lg font-semibold text-ink-faint">unavailable</p>
      </div>
      <p className="mt-1.5 text-xs text-ink-faint">{reason}</p>
    </div>
  );
}
