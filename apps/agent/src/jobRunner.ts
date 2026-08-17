import { validateJob, isNativeJob, type Json, type JobKind, type JobRow } from '@hub/shared';
import type { HubClient } from './supabase.js';
import type { RootResolver } from './roots.js';
import type { AgentConfig } from './config.js';
import type { AgentCapabilities } from './device.js';
import { buildJobArgs } from './jobArgs.js';
import { runScript } from './powershell.js';
import { log, describeError } from './logger.js';

/**
 * Claim jobs and run them.
 *
 * The controlling idea: rows arriving from the database are untrusted input,
 * not instructions. Every job is re-validated against the compiled-in catalog
 * before anything executes, so the database can only ever select from actions
 * this binary already knows how to perform. A row with an unknown kind, an
 * unexpected parameter, or a missing confirmation is failed and recorded — it
 * is never coerced into something runnable.
 */

export type NativeJobHandler = (job: JobRow, params: Record<string, unknown>) => Promise<unknown>;

export interface JobRunnerOptions {
  client: HubClient;
  deviceId: string;
  resolver: RootResolver;
  config: AgentConfig;
  capabilities: AgentCapabilities;
  nativeHandlers: Partial<Record<JobKind, NativeJobHandler>>;
}

/** Keep the tail: a failure message is almost always at the end of the output. */
function tail(text: string, limit = 4000): string | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length <= limit ? trimmed : trimmed.slice(trimmed.length - limit);
}

export class JobRunner {
  private readonly options: JobRunnerOptions;
  private running = 0;
  private draining = false;

  constructor(options: JobRunnerOptions) {
    this.options = options;
  }

  get activeCount(): number {
    return this.running;
  }

  /**
   * Claim and run jobs until the queue is empty.
   *
   * Guarded against re-entry: a realtime notification and the backstop poll
   * routinely fire at the same moment, and both call this.
   */
  async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;

    try {
      for (;;) {
        if (this.running >= this.options.config.maxConcurrentJobs) return;

        const job = await this.claim();
        if (!job) return;

        this.running += 1;
        try {
          await this.execute(job);
        } finally {
          this.running -= 1;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private async claim(): Promise<JobRow | null> {
    const { data, error } = await this.options.client.rpc('claim_next_job', {
      p_device_id: this.options.deviceId,
    });

    if (error) {
      log.warn('claim failed', { error: error.message });
      return null;
    }

    const rows = (data ?? []) as JobRow[];
    return rows[0] ?? null;
  }

  private async finish(
    jobId: string,
    status: 'succeeded' | 'failed',
    fields: { result?: unknown; error?: string | null; logTail?: string | null },
  ): Promise<void> {
    const { error } = await this.options.client
      .from('jobs')
      .update({
        status,
        finished_at: new Date().toISOString(),
        result: (fields.result ?? {}) as Json,
        error: fields.error ?? null,
        log_tail: fields.logTail ?? null,
      })
      .eq('id', jobId);

    if (error) log.error('could not record job outcome', { jobId, status, error: error.message });
  }

  private async execute(job: JobRow): Promise<void> {
    const startedAt = Date.now();
    log.info('job claimed', { jobId: job.id, kind: job.kind });

    // Gate 1: the catalog. An unknown kind or a parameter that fails its schema
    // stops here, before any path resolution or process spawn.
    const validation = validateJob(job.kind, job.params);
    if (!validation.ok) {
      log.warn('job rejected by catalog validation', { jobId: job.id, kind: job.kind, reason: validation.error });
      await this.finish(job.id, 'failed', {
        error: `rejected: ${validation.error}`,
        result: { rejected: true, stage: 'validation' },
      });
      return;
    }

    const { kind, definition, params } = validation;

    // Gate 2: confirmation. The RLS insert policy enforces this too; checking
    // again here means a policy that is ever loosened does not silently make
    // destructive jobs runnable without a prompt.
    if (definition.requiresConfirmation && job.confirmed !== true) {
      await this.finish(job.id, 'failed', {
        error: `${kind} requires explicit confirmation and the job was not marked confirmed`,
        result: { rejected: true, stage: 'confirmation' },
      });
      return;
    }

    // Gate 3: elevation. Failing up front with a clear reason beats letting the
    // script run and return half a result.
    if (definition.requiresElevation && !this.options.capabilities.elevated) {
      await this.finish(job.id, 'failed', {
        error: `${kind} requires an elevated agent. Restart the agent from an Administrator shell.`,
        result: { rejected: true, stage: 'elevation' },
      });
      return;
    }

    if (definition.requiresElevation && !this.options.config.allowElevatedJobs) {
      await this.finish(job.id, 'failed', {
        error: `${kind} needs elevation but allowElevatedJobs is false in hub.config.json`,
        result: { rejected: true, stage: 'policy' },
      });
      return;
    }

    const { error: startError } = await this.options.client
      .from('jobs')
      .update({ status: 'running', started_at: new Date().toISOString() })
      .eq('id', job.id);

    if (startError) log.warn('could not mark job running', { jobId: job.id, error: startError.message });

    try {
      if (isNativeJob(kind)) {
        const handler = this.options.nativeHandlers[kind];
        if (!handler) throw new Error(`no native handler registered for ${kind}`);

        const result = await handler(job, params);
        await this.finish(job.id, 'succeeded', { result });
        log.info('job succeeded', { jobId: job.id, kind, ms: Date.now() - startedAt });
        return;
      }

      // Path parameters become absolute paths only here, through the resolver,
      // which canonicalises and verifies containment against configured roots.
      const args = await buildJobArgs({ kind, params, resolver: this.options.resolver });

      const result = await runScript({
        scriptName: definition.script,
        args,
        timeoutMs: definition.timeoutMs,
      });

      const logTail = tail(result.stderr) ?? tail(result.stdout);

      if (result.timedOut) {
        await this.finish(job.id, 'failed', {
          error: `${kind} timed out after ${definition.timeoutMs}ms`,
          result: { timedOut: true },
          logTail,
        });
        log.warn('job timed out', { jobId: job.id, kind });
        return;
      }

      if (!result.ok) {
        // A script that fails on purpose still emits a JSON body explaining
        // why; prefer that message over a bare exit code.
        const structured =
          result.parsed && typeof result.parsed === 'object'
            ? ((result.parsed as { error?: string }).error ?? null)
            : null;

        await this.finish(job.id, 'failed', {
          error:
            structured ??
            result.parseError ??
            `${definition.script} exited with code ${result.exitCode}`,
          result: (result.parsed as Json) ?? { exitCode: result.exitCode },
          logTail,
        });
        log.warn('job failed', { jobId: job.id, kind, exitCode: result.exitCode });
        return;
      }

      await this.finish(job.id, 'succeeded', {
        result: result.parsed,
        logTail: result.stderr.trim().length > 0 ? logTail : null,
      });
      log.info('job succeeded', { jobId: job.id, kind, ms: Date.now() - startedAt });
    } catch (error) {
      const message = describeError(error);
      log.error('job threw', { jobId: job.id, kind, error: message });
      await this.finish(job.id, 'failed', { error: message, result: { stage: 'execution' } });
    }
  }
}
