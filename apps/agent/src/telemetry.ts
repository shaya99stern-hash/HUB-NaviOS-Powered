import { telemetrySnapshotSchema, type Json } from '@hub/shared';
import type { HubClient } from './supabase.js';
import { runScript } from './powershell.js';
import { heartbeat } from './device.js';
import { log, describeError } from './logger.js';

/** Periodic system snapshots, written to the telemetry table. */

export interface TelemetryLoopOptions {
  client: HubClient;
  deviceId: string;
  intervalSeconds: number;
  agentVersion: string;
}

export class TelemetryLoop {
  private readonly options: TelemetryLoopOptions;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private inFlight = false;

  constructor(options: TelemetryLoopOptions) {
    this.options = options;
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;

    void this.capture();
    this.timer = setInterval(() => void this.capture(), this.options.intervalSeconds * 1000);
    this.timer.unref?.();

    log.info('telemetry loop started', { intervalSeconds: this.options.intervalSeconds });
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Capture one snapshot and store it.
   *
   * Never throws: a failed capture is logged and the loop continues. Telemetry
   * that stops arriving is visible in the UI as a stale last-seen time, which
   * is the honest representation of "this machine stopped reporting".
   */
  async capture(): Promise<void> {
    if (this.stopped || this.inFlight) return;

    // A snapshot taking longer than the interval would otherwise stack up
    // PowerShell processes until the machine is unusable.
    this.inFlight = true;

    try {
      const result = await runScript({
        scriptName: 'Get-SystemTelemetry.ps1',
        args: [],
        timeoutMs: 60_000,
      });

      if (!result.ok || result.parsed === null) {
        log.warn('telemetry capture failed', {
          parseError: result.parseError,
          exitCode: result.exitCode,
          stderr: result.stderr.slice(0, 300),
        });
        return;
      }

      // Validate before storing. A snapshot that does not match the schema
      // would otherwise reach the dashboard and render as a broken chart or a
      // misleading zero.
      const parsed = telemetrySnapshotSchema.safeParse(result.parsed);
      if (!parsed.success) {
        log.warn('telemetry snapshot failed schema validation', {
          issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`),
        });
        return;
      }

      const snapshot = parsed.data;

      const { error } = await this.options.client.from('telemetry').insert({
        device_id: this.options.deviceId,
        captured_at: snapshot.capturedAt,
        snapshot: snapshot as unknown as Json,
      });

      if (error) {
        log.warn('telemetry insert failed', { error: error.message });
        return;
      }

      await heartbeat(this.options.client, this.options.deviceId, this.options.agentVersion);

      if (snapshot.collectionWarnings.length > 0) {
        log.debug('telemetry collected with warnings', {
          count: snapshot.collectionWarnings.length,
          first: snapshot.collectionWarnings[0],
        });
      }
    } catch (error) {
      log.warn('telemetry capture threw', { error: describeError(error) });
    } finally {
      this.inFlight = false;
    }
  }
}
