# Architecture

## Shape

```
  iPhone PWA                  Supabase                    Windows desktop
 ┌────────────┐          ┌──────────────────┐          ┌──────────────────┐
 │  Next.js   │  insert  │  jobs            │  realtime│  agent (Node)    │
 │  installed │─────────▶│  telemetry       │─────────▶│  ├─ job runner   │
 │  to home   │◀─────────│  mirror_entries  │◀─────────│  ├─ telemetry    │
 │  screen    │  realtime│  devices         │  writes  │  ├─ mirror watch │
 └────────────┘          │  Storage bucket  │          │  └─ PowerShell   │
                         └──────────────────┘          └──────────────────┘
```

The phone and the desktop never connect to each other. The phone writes a row;
the desktop is subscribed and picks it up. Nothing listens on the desktop, no
ports are forwarded, and no dynamic DNS is involved — the desktop makes only
outbound connections, which is why this works behind NAT, on hotel wifi, and
through a corporate firewall without configuration.

## A job, end to end

1. **Queue.** The PWA validates parameters with `validateJob` — the same function
   the agent uses — then inserts a `jobs` row. The RLS insert policy independently
   requires `status = 'queued'`, a sane expiry, and `confirmed = true` for
   destructive kinds.
2. **Dispatch.** Postgres Realtime pushes the insert to the subscribed agent,
   typically within a second. A 30-second poll runs as a backstop, because a
   websocket can die without emitting an error — a laptop suspending, a NAT
   dropping the connection — and queued jobs would otherwise sit untouched until
   the process restarted.
3. **Claim.** The agent calls `claim_next_job`, which uses `FOR UPDATE SKIP
   LOCKED` so two agents (or one agent restarting mid-poll) cannot run the same
   job twice. Expired jobs are retired in the same pass, so a laptop waking from
   sleep does not execute a backup queued yesterday.
4. **Validate.** Three gates before anything spawns: catalog validation,
   confirmation, elevation. A rejected job is recorded as failed with the reason.
5. **Resolve.** `rootId` becomes an absolute path through `RootResolver`, which
   canonicalises via `realpath` and verifies containment.
6. **Execute.** `execFile('powershell.exe', ['-File', script, ...args])`. Argument
   array, never a command string.
7. **Report.** The script emits one JSON object; the agent writes it to
   `jobs.result` and the PWA re-renders from its realtime subscription.

## Why the pieces are shaped this way

**The catalog is shared, not duplicated.** Both halves import
`packages/shared`. The UI cannot offer a job the agent would reject, and the
agent cannot accept one the UI does not know about — they are the same source
file. The alternative, a REST contract documented in prose, drifts.

**The agent re-validates what it already validated.** The UI checks parameters
before inserting; the agent checks again after reading. This is not
belt-and-braces so much as a recognition that the database is reachable by
things other than the UI.

**Hashes decide sync, not timestamps.** `resolveMirrorState` compares three
facts: the hash on disk, the hash in storage, and the hash recorded at the last
successful sync. Clock skew between a phone, a desktop, and Postgres is routine,
and an mtime-driven mirror will confidently delete real work because of it.
Timestamps are used only to break ties.

**Conflicts are surfaced, never resolved.** When both sides changed since the
last sync, the agent renames the local file to `name (conflict TIMESTAMP).ext`
before writing the remote version, and the UI asks which to keep. Silent
last-write-wins is the behaviour that quietly eats a morning's work.

**Deletes never propagate automatically.** `actionForState` returns `manual` for
both delete directions. A file vanishing locally can mean a failing disk, a sync
bug, or a mistake — and the cloud copy may be the only one left.

**Missing readings are null, never zero.** A desktop has no battery. Most consumer
motherboards expose no readable ACPI thermal zone. SMART is usually hidden behind
a USB bridge. Each of those renders as "unavailable" with a reason, because a
battery at 0% wear and a battery whose firmware would not say are opposite
findings that a zero would make identical.

## Free-tier headroom

Supabase free tier: 500 MB Postgres, 1 GB Storage, 2 GB egress, and projects
that pause after a week of inactivity.

Telemetry is the only table that grows without bound — one desktop reporting
every 60 seconds writes about 1,440 rows a day, so `prune_history()` keeps
full-resolution data for 7 days, then **thins to one sample per hour rather than
deleting**, so long-run trends like battery wear and thermal drift survive at low
cost. Jobs and events are kept 30 days.

Call it periodically from the agent, or schedule it with `pg_cron` if enabled:

```sql
select public.prune_history();
```

Storage: the bucket has a 50 MB per-object limit so one accidental upload cannot
consume the whole allowance. Files above it are indexed and flagged rather than
retried forever. Mirror only what you actually need on the phone.

Realtime is enabled on `jobs`, `devices`, and `mirror_entries`, but deliberately
not on `telemetry` — that table is the highest-volume writer and the UI polls it
every 30 seconds instead, keeping the message budget for job dispatch where
latency is visible.

The pause-after-inactivity behaviour is worth knowing: a project nobody touches
for a week goes to sleep and needs a manual resume from the dashboard. A running
agent heartbeating every 60 seconds keeps it awake.

## What this cannot do

Real limits, not roadmap items:

**iPhone self-telemetry.** Safari exposes no Battery Status API (removed as a
fingerprinting vector), no thermal API, and no CPU counters. Not a permission
issue and not polyfillable — the data is not available to any web app. What the
browser *does* give is storage quota and usage, logical core count, and screen
metrics, and the app shows exactly those. Native iPhone battery health is in
Settings → Battery → Battery Health.

**Desktop temperatures are frequently unavailable.** `MSAcpi_ThermalZoneTemperature`
is the only source Windows offers without a kernel driver, and many boards
implement no readable zone. Tools like HWiNFO read sensor chips directly over
SMBus with a signed driver — outside what this agent does.

**"Throttling" is inferred, not measured.** Windows exposes no throttle flag to
userland. The heuristic is: clock materially below rated maximum while under
load. It is named `throttlingSuspected` for that reason.

**Battery cycle count is often missing.** Many OEM batteries do not report it.
Where absent it is null rather than 0, so a four-year-old laptop does not appear
to have an unused battery.

**Wake-on-LAN is not implemented.** A sleeping desktop cannot be woken by writing
a database row. Jobs queue and run when it comes back, subject to the expiry.

**The security audit will not find a rootkit.** See
[SECURITY.md](SECURITY.md#honest-limits).

## Extending it

Adding a job is four files and a test run — see
[JOBS.md](JOBS.md#adding-a-job). The `switch` in `apps/agent/src/jobArgs.ts` is
exhaustive over `JobKind`, so forgetting the argument mapping is a compile error
rather than a job that runs with no arguments.

Regenerate the job reference after any catalog change:

```bash
node scripts/generate-job-docs.mjs
```
