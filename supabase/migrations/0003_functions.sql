-- Job dispatch helpers and retention.

-- Atomically hand the next queued job to a single agent.
--
-- `for update skip locked` is what makes this safe to call from more than one
-- agent process (or the same agent restarting mid-poll) without two of them
-- running the same job. Expired jobs are retired in the same pass so a laptop
-- resuming from sleep does not execute a backup somebody queued yesterday.
create or replace function public.claim_next_job(p_device_id uuid)
returns setof public.jobs
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_job public.jobs;
begin
  update public.jobs
     set status = 'expired',
         finished_at = now(),
         error = 'expired before an agent claimed it'
   where device_id = p_device_id
     and status = 'queued'
     and expires_at <= now();

  select * into v_job
    from public.jobs
   where device_id = p_device_id
     and status = 'queued'
     and expires_at > now()
   order by priority desc, requested_at
   for update skip locked
   limit 1;

  if not found then
    return;
  end if;

  update public.jobs
     set status = 'claimed',
         claimed_at = now(),
         attempts = attempts + 1
   where id = v_job.id
  returning * into v_job;

  return next v_job;
end;
$$;

-- Heartbeat. Called by the agent on its telemetry interval.
create or replace function public.touch_device(
  p_device_id uuid,
  p_agent_version text default null
)
returns void
language plpgsql
security invoker
set search_path = public
as $$
begin
  update public.devices
     set last_seen_at = now(),
         status = 'online',
         agent_version = coalesce(p_agent_version, agent_version)
   where id = p_device_id;
end;
$$;

-- Devices that stopped reporting are marked offline rather than lingering as
-- "online" forever. Cheap enough to call from the UI's polling loop.
create or replace function public.reap_stale_devices(p_stale_after interval default interval '5 minutes')
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_count integer;
begin
  update public.devices
     set status = 'offline'
   where status = 'online'
     and (last_seen_at is null or last_seen_at < now() - p_stale_after);

  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Retention. The free tier gives 500 MB of Postgres; a single desktop reporting
-- every 60 seconds writes ~1,440 telemetry rows a day, so this is not optional
-- if the project is meant to run unattended for months.
--
-- Keeps full-resolution telemetry for the recent window, then thins older data
-- to one sample per hour instead of deleting it outright, so long-run trends
-- (battery wear, thermal drift) survive.
create or replace function public.prune_history(
  p_telemetry_full_days integer default 7,
  p_telemetry_keep_days integer default 90,
  p_job_keep_days integer default 30,
  p_event_keep_days integer default 30
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_thinned integer;
  v_telemetry integer;
  v_jobs integer;
  v_events integer;
begin
  with ranked as (
    select id,
           row_number() over (
             partition by device_id, date_trunc('hour', captured_at)
             order by captured_at
           ) as rn
      from public.telemetry
     where captured_at < now() - make_interval(days => p_telemetry_full_days)
       and captured_at >= now() - make_interval(days => p_telemetry_keep_days)
  )
  delete from public.telemetry t using ranked r
   where t.id = r.id and r.rn > 1;
  get diagnostics v_thinned = row_count;

  delete from public.telemetry
   where captured_at < now() - make_interval(days => p_telemetry_keep_days);
  get diagnostics v_telemetry = row_count;

  delete from public.jobs
   where finished_at is not null
     and finished_at < now() - make_interval(days => p_job_keep_days);
  get diagnostics v_jobs = row_count;

  delete from public.events
   where created_at < now() - make_interval(days => p_event_keep_days);
  get diagnostics v_events = row_count;

  return jsonb_build_object(
    'telemetry_thinned', v_thinned,
    'telemetry_deleted', v_telemetry,
    'jobs_deleted', v_jobs,
    'events_deleted', v_events
  );
end;
$$;

grant execute on function public.claim_next_job(uuid) to authenticated;
grant execute on function public.touch_device(uuid, text) to authenticated;
grant execute on function public.reap_stale_devices(interval) to authenticated;
grant execute on function public.prune_history(integer, integer, integer, integer) to authenticated;
