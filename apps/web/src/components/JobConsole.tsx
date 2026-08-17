'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  JOB_CATALOG,
  JOB_KINDS,
  validateJob,
  type DeviceRootRow,
  type Json,
  type JobKind,
  type JobRow,
  type RiskLevel,
} from '@hub/shared';
import { getSupabase } from '@/lib/supabase';
import { formatRelativeTime, humaniseJobKind } from '@/lib/format';

/**
 * Queue jobs and watch them run.
 *
 * The catalog drives this UI directly, so the actions offered here are exactly
 * the actions the agent will accept — a job cannot be surfaced that the agent
 * would reject, and none can be added without a catalog entry. Parameters are
 * validated with the same `validateJob` the agent uses before the row is even
 * inserted, so a bad form value fails here with a readable message instead of
 * becoming a failed job.
 */

interface Props {
  deviceId: string;
  roots: DeviceRootRow[];
  capabilities: Json;
}

const RISK_LABEL: Record<RiskLevel, string> = {
  read: 'Read-only',
  write: 'Writes files',
  system: 'Changes hardware state',
};

const RISK_TONE: Record<RiskLevel, string> = {
  read: 'bg-ok/15 text-ok',
  write: 'bg-warn/15 text-warn',
  system: 'bg-danger/15 text-danger',
};

const STATUS_TONE: Record<string, string> = {
  queued: 'bg-ink-faint/15 text-ink-muted',
  claimed: 'bg-accent/15 text-accent',
  running: 'bg-accent/15 text-accent',
  succeeded: 'bg-ok/15 text-ok',
  failed: 'bg-danger/15 text-danger',
  cancelled: 'bg-ink-faint/15 text-ink-muted',
  expired: 'bg-ink-faint/15 text-ink-muted',
};

export function JobConsole({ deviceId, roots, capabilities }: Props) {
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [selected, setSelected] = useState<JobKind>('telemetry.snapshot');
  const [confirmed, setConfirmed] = useState(false);
  const [params, setParams] = useState<Record<string, unknown>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const definition = JOB_CATALOG[selected];
  const elevated = isElevated(capabilities);
  const writableRoots = useMemo(() => roots.filter((root) => !root.read_only), [roots]);

  const loadJobs = useCallback(async () => {
    const { data, error: queryError } = await getSupabase()
      .from('jobs')
      .select('*')
      .eq('device_id', deviceId)
      .order('requested_at', { ascending: false })
      .limit(20);

    if (!queryError) setJobs(data ?? []);
  }, [deviceId]);

  useEffect(() => {
    void loadJobs();

    const supabase = getSupabase();
    const channel = supabase
      .channel(`jobs-${deviceId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'jobs', filter: `device_id=eq.${deviceId}` },
        () => void loadJobs(),
      )
      .subscribe();

    return () => {
      void supabase.removeChannel(channel);
    };
  }, [deviceId, loadJobs]);

  // Clear per-job state when switching, so a confirmation ticked for a backup
  // cannot carry over to a USB reset.
  useEffect(() => {
    setConfirmed(false);
    setError(null);
    setParams(defaultParamsFor(selected, roots));
  }, [selected, roots]);

  async function queueJob() {
    setBusy(true);
    setError(null);

    try {
      // Same validator the agent runs. Catching it here turns a schema
      // violation into an inline message rather than a failed job row.
      const validation = validateJob(selected, params);
      if (!validation.ok) {
        setError(validation.error);
        return;
      }

      const { error: insertError } = await getSupabase()
        .from('jobs')
        .insert({
          device_id: deviceId,
          kind: selected,
          params: validation.params as Json,
          status: 'queued',
          confirmed: definition.requiresConfirmation ? confirmed : false,
          expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
        });

      if (insertError) setError(insertError.message);
      else {
        setConfirmed(false);
        void loadJobs();
      }
    } finally {
      setBusy(false);
    }
  }

  const blockedReason = blockReason({ definition, elevated, roots, writableRoots, confirmed });

  return (
    <div className="space-y-5">
      <section className="card">
        <h2 className="font-medium">Run a job</h2>

        <label htmlFor="job-kind" className="mb-1 mt-3 block text-sm font-medium">
          Action
        </label>
        <select
          id="job-kind"
          className="field"
          value={selected}
          onChange={(event) => setSelected(event.target.value as JobKind)}
        >
          {(['read', 'write', 'system'] as const).map((risk) => (
            <optgroup key={risk} label={RISK_LABEL[risk]}>
              {JOB_KINDS.filter((kind) => JOB_CATALOG[kind].risk === risk).map((kind) => (
                <option key={kind} value={kind}>
                  {humaniseJobKind(kind)}
                </option>
              ))}
            </optgroup>
          ))}
        </select>

        <p className="mt-2 text-sm text-ink-muted">{definition.summary}</p>

        <div className="mt-3 flex flex-wrap gap-2">
          <span className={`chip ${RISK_TONE[definition.risk]}`}>{RISK_LABEL[definition.risk]}</span>
          {definition.requiresElevation ? (
            <span className="chip bg-ink-faint/15 text-ink-muted">Needs elevation</span>
          ) : null}
        </div>

        <JobParams kind={selected} params={params} setParams={setParams} roots={roots} />

        {definition.requiresConfirmation ? (
          <label className="mt-4 flex items-start gap-2 rounded-lg border border-warn/40 bg-warn/10 p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>
              I understand this changes the machine.{' '}
              {selected === 'hardware.usb.reenumerate'
                ? 'USB input devices will disconnect for a few seconds.'
                : selected === 'backup.run'
                  ? 'Files will be written to the destination root.'
                  : 'Hardware state will change.'}
            </span>
          </label>
        ) : null}

        {error ? (
          <p role="alert" className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
            {error}
          </p>
        ) : null}

        {blockedReason ? <p className="mt-3 text-sm text-ink-muted">{blockedReason}</p> : null}

        <button
          type="button"
          className="btn-primary mt-4 w-full"
          disabled={busy || blockedReason !== null}
          onClick={() => void queueJob()}
        >
          {busy ? 'Queueing…' : 'Queue job'}
        </button>
      </section>

      <section>
        <h2 className="mb-2 font-medium">Recent jobs</h2>
        {jobs.length === 0 ? (
          <p className="text-sm text-ink-muted">Nothing run yet.</p>
        ) : (
          <ul className="space-y-2">
            {jobs.map((job) => (
              <JobRowItem key={job.id} job={job} />
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function JobRowItem({ job }: { job: JobRow }) {
  const [open, setOpen] = useState(false);
  const tone = STATUS_TONE[job.status] ?? 'bg-ink-faint/15 text-ink-muted';

  return (
    <li className="card">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-3 text-left"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{humaniseJobKind(job.kind)}</p>
          <p className="text-xs text-ink-faint">{formatRelativeTime(job.requested_at)}</p>
        </div>
        <span className={`chip shrink-0 ${tone}`}>{job.status}</span>
      </button>

      {open ? (
        <div className="mt-3 space-y-2 border-t border-edge pt-3 text-sm">
          {job.error ? <p className="text-danger">{job.error}</p> : null}
          <pre className="max-h-64 overflow-auto rounded-lg bg-surface-sunken p-3 font-mono text-xs">
            {JSON.stringify(job.result, null, 2)}
          </pre>
          {job.log_tail ? (
            <details>
              <summary className="cursor-pointer text-xs text-ink-muted">Output tail</summary>
              <pre className="mt-2 max-h-48 overflow-auto rounded-lg bg-surface-sunken p-3 font-mono text-xs">
                {job.log_tail}
              </pre>
            </details>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Parameter inputs for the job kinds that take them. */
function JobParams({
  kind,
  params,
  setParams,
  roots,
}: {
  kind: JobKind;
  params: Record<string, unknown>;
  setParams: (next: Record<string, unknown>) => void;
  roots: DeviceRootRow[];
}) {
  const update = (key: string, value: unknown) => setParams({ ...params, [key]: value });
  const writable = roots.filter((root) => !root.read_only);

  if (kind === 'backup.run' || kind === 'backup.verify') {
    return (
      <div className="mt-3 space-y-3">
        <RootSelect
          id="source-root"
          label="Source"
          roots={roots}
          value={String(params['sourceRootId'] ?? '')}
          onChange={(value) => update('sourceRootId', value)}
        />
        <RootSelect
          id="dest-root"
          label="Destination"
          roots={writable}
          value={String(params['destRootId'] ?? '')}
          onChange={(value) => update('destRootId', value)}
          hint={writable.length === 0 ? 'No writable roots are configured on this agent.' : undefined}
        />
        {kind === 'backup.run' ? (
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5"
              checked={params['mirrorDeletes'] === true}
              onChange={(event) => update('mirrorDeletes', event.target.checked)}
            />
            <span>
              Mirror deletions
              <span className="block text-xs text-ink-faint">
                Removes files from the backup that no longer exist at the source. Off by default so a sync
                fault cannot propagate into the backup.
              </span>
            </span>
          </label>
        ) : null}
      </div>
    );
  }

  if (kind === 'mirror.scan') {
    return (
      <div className="mt-3 space-y-3">
        <RootSelect
          id="scan-root"
          label="Root"
          roots={roots}
          value={String(params['rootId'] ?? '')}
          onChange={(value) => update('rootId', value)}
        />
        <div>
          <label htmlFor="max-depth" className="mb-1 block text-sm font-medium">
            Maximum depth
          </label>
          <input
            id="max-depth"
            type="number"
            className="field"
            min={1}
            max={16}
            value={Number(params['maxDepth'] ?? 6)}
            onChange={(event) => update('maxDepth', Number(event.target.value))}
          />
        </div>
      </div>
    );
  }

  if (kind === 'hardware.usb.reenumerate') {
    return (
      <div className="mt-3">
        <label htmlFor="usb-scope" className="mb-1 block text-sm font-medium">
          Scope
        </label>
        <select
          id="usb-scope"
          className="field"
          value={String(params['scope'] ?? 'hubs')}
          onChange={(event) => update('scope', event.target.value)}
        >
          <option value="hubs">Hubs</option>
          <option value="controllers">Host controllers</option>
        </select>
        <p className="mt-1 text-xs text-ink-faint">
          Restricted to USB hubs and controllers. The same primitive aimed at a storage or network device
          would take the machine offline.
        </p>
      </div>
    );
  }

  if (kind === 'diagnostics.cpu') {
    return (
      <div className="mt-3">
        <label htmlFor="top-n" className="mb-1 block text-sm font-medium">
          Processes to list
        </label>
        <input
          id="top-n"
          type="number"
          className="field"
          min={1}
          max={50}
          value={Number(params['topN'] ?? 10)}
          onChange={(event) => update('topN', Number(event.target.value))}
        />
      </div>
    );
  }

  return null;
}

function RootSelect({
  id,
  label,
  roots,
  value,
  onChange,
  hint,
}: {
  id: string;
  label: string;
  roots: DeviceRootRow[];
  value: string;
  onChange: (value: string) => void;
  hint?: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="mb-1 block text-sm font-medium">
        {label}
      </label>
      <select id={id} className="field" value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">Select a root…</option>
        {roots.map((root) => (
          <option key={root.id} value={root.root_id}>
            {root.label}
          </option>
        ))}
      </select>
      {hint ? <p className="mt-1 text-xs text-warn">{hint}</p> : null}
    </div>
  );
}

function defaultParamsFor(kind: JobKind, roots: DeviceRootRow[]): Record<string, unknown> {
  const firstRoot = roots[0]?.root_id ?? '';
  const firstWritable = roots.find((root) => !root.read_only)?.root_id ?? '';

  switch (kind) {
    case 'backup.run':
      return { sourceRootId: firstRoot, destRootId: firstWritable, mirrorDeletes: false };
    case 'backup.verify':
      return { sourceRootId: firstRoot, destRootId: firstWritable };
    case 'mirror.scan':
      return { rootId: firstRoot, maxDepth: 6 };
    case 'hardware.usb.reenumerate':
      return { scope: 'hubs', settleMs: 2000 };
    case 'diagnostics.cpu':
      return { topN: 10 };
    case 'security.listeners':
      return { includeLoopback: false };
    default:
      return {};
  }
}

function blockReason({
  definition,
  elevated,
  roots,
  writableRoots,
  confirmed,
}: {
  definition: (typeof JOB_CATALOG)[JobKind];
  elevated: boolean;
  roots: DeviceRootRow[];
  writableRoots: DeviceRootRow[];
  confirmed: boolean;
}): string | null {
  if (definition.requiresElevation && !elevated) {
    return 'This job needs an elevated agent. Restart the agent from an Administrator shell.';
  }
  if (definition.requiresConfirmation && !confirmed) {
    return 'Tick the confirmation above to queue this job.';
  }
  if ((definition.kind === 'backup.run' || definition.kind === 'backup.verify') && roots.length === 0) {
    return 'No roots are configured on this agent. Add them to hub.config.json.';
  }
  if (definition.kind === 'backup.run' && writableRoots.length === 0) {
    return 'A backup needs a writable destination root. All configured roots are read-only.';
  }
  return null;
}

function isElevated(capabilities: Json): boolean {
  if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities)) return true;
  const value = (capabilities as Record<string, unknown>)['elevated'];
  return value === undefined ? true : value === true;
}
