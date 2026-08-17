-- Hub Powered by NaviOS — core schema
--
-- Sized for the Supabase free tier (500 MB Postgres, 1 GB storage). Telemetry
-- is the only table that grows without bound, so it is partition-friendly by
-- captured_at and has a pruning helper in 0003_functions.sql.

create extension if not exists "pgcrypto";

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------

create type device_platform as enum ('windows', 'ios', 'android', 'other');
create type device_status   as enum ('online', 'offline', 'unenrolled');
create type event_level     as enum ('debug', 'info', 'warn', 'error');

create type job_status as enum (
  'queued', 'claimed', 'running', 'succeeded', 'failed', 'cancelled', 'expired'
);

create type mirror_state as enum (
  'synced', 'local_ahead', 'remote_ahead', 'conflict',
  'local_only', 'remote_only', 'deleted_local', 'deleted_remote'
);

-- ---------------------------------------------------------------------------
-- Devices
-- ---------------------------------------------------------------------------

create table public.devices (
  id            uuid primary key default gen_random_uuid(),
  owner_id      uuid not null references auth.users (id) on delete cascade,
  name          text not null check (char_length(name) between 1 and 120),
  platform      device_platform not null default 'other',
  agent_version text,
  status        device_status not null default 'unenrolled',
  last_seen_at  timestamptz,
  enrolled_at   timestamptz not null default now(),
  -- Agent-reported feature flags (elevation available, configured roots, ...).
  capabilities  jsonb not null default '{}'::jsonb,
  created_at    timestamptz not null default now(),

  unique (owner_id, name)
);

create index devices_owner_idx on public.devices (owner_id);

-- Roots the desktop operator has opted in to exposing. The absolute path is
-- deliberately absent: it lives in the agent's local config and never leaves
-- the machine, so a database compromise cannot learn or redirect it.
create table public.device_roots (
  id            uuid primary key default gen_random_uuid(),
  device_id     uuid not null references public.devices (id) on delete cascade,
  owner_id      uuid not null references auth.users (id) on delete cascade,
  root_id       text not null check (root_id ~ '^[a-z0-9][a-z0-9_-]*$'),
  label         text not null,
  mirror_enabled boolean not null default false,
  read_only     boolean not null default true,
  created_at    timestamptz not null default now(),

  unique (device_id, root_id)
);

create index device_roots_device_idx on public.device_roots (device_id);

-- ---------------------------------------------------------------------------
-- Jobs
-- ---------------------------------------------------------------------------

create table public.jobs (
  id           uuid primary key default gen_random_uuid(),
  device_id    uuid not null references public.devices (id) on delete cascade,
  owner_id     uuid not null references auth.users (id) on delete cascade,
  -- Validated against the TypeScript catalog on both sides. Stored as text so
  -- adding a job kind does not require a migration, but the agent refuses any
  -- kind it cannot find in its own compiled-in catalog.
  kind         text not null check (char_length(kind) between 1 and 64),
  params       jsonb not null default '{}'::jsonb,
  status       job_status not null default 'queued',
  priority     smallint not null default 0 check (priority between -10 and 10),
  attempts     smallint not null default 0,
  max_attempts smallint not null default 1 check (max_attempts between 1 and 5),
  -- The UI sets this for catalog entries flagged requiresConfirmation.
  confirmed    boolean not null default false,
  requested_at timestamptz not null default now(),
  claimed_at   timestamptz,
  started_at   timestamptz,
  finished_at  timestamptz,
  -- A job nobody picked up should not execute days later when a laptop wakes.
  expires_at   timestamptz not null default now() + interval '1 hour',
  result       jsonb not null default '{}'::jsonb,
  error        text,
  log_tail     text check (log_tail is null or char_length(log_tail) <= 16384)
);

-- Drives the claim query; partial index keeps it small as history accumulates.
create index jobs_dispatch_idx
  on public.jobs (device_id, priority desc, requested_at)
  where status = 'queued';

create index jobs_device_recent_idx on public.jobs (device_id, requested_at desc);
create index jobs_owner_idx on public.jobs (owner_id);

-- ---------------------------------------------------------------------------
-- Telemetry
-- ---------------------------------------------------------------------------

create table public.telemetry (
  id          uuid primary key default gen_random_uuid(),
  device_id   uuid not null references public.devices (id) on delete cascade,
  owner_id    uuid not null references auth.users (id) on delete cascade,
  captured_at timestamptz not null,
  snapshot    jsonb not null,
  created_at  timestamptz not null default now()
);

create index telemetry_device_time_idx on public.telemetry (device_id, captured_at desc);

-- ---------------------------------------------------------------------------
-- File mirror
-- ---------------------------------------------------------------------------

create table public.mirror_entries (
  id                 uuid primary key default gen_random_uuid(),
  device_id          uuid not null references public.devices (id) on delete cascade,
  owner_id           uuid not null references auth.users (id) on delete cascade,
  root_id            text not null,
  path               text not null check (char_length(path) between 1 and 1024),
  size_bytes         bigint not null default 0 check (size_bytes >= 0),
  sha256             text check (sha256 is null or sha256 ~ '^[a-f0-9]{64}$'),
  synced_sha256      text check (synced_sha256 is null or synced_sha256 ~ '^[a-f0-9]{64}$'),
  local_modified_at  timestamptz,
  remote_modified_at timestamptz,
  state              mirror_state not null default 'local_only',
  storage_key        text,
  updated_at         timestamptz not null default now(),

  unique (device_id, root_id, path)
);

create index mirror_entries_device_idx on public.mirror_entries (device_id, root_id);
-- Lets the UI surface "needs attention" without scanning the whole table.
create index mirror_entries_pending_idx
  on public.mirror_entries (device_id, state)
  where state in ('conflict', 'local_ahead', 'remote_ahead');

-- ---------------------------------------------------------------------------
-- Events / audit log
-- ---------------------------------------------------------------------------

create table public.events (
  id         uuid primary key default gen_random_uuid(),
  device_id  uuid references public.devices (id) on delete cascade,
  owner_id   uuid not null references auth.users (id) on delete cascade,
  level      event_level not null default 'info',
  source     text not null,
  message    text not null,
  data       jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index events_owner_time_idx on public.events (owner_id, created_at desc);
create index events_device_time_idx on public.events (device_id, created_at desc);

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create trigger mirror_entries_updated_at
  before update on public.mirror_entries
  for each row execute function public.set_updated_at();

-- owner_id is derived from the parent device rather than trusted from the
-- client, so a caller cannot file rows against somebody else's device even if
-- they guess its id — the insert simply fails the RLS check afterwards.
create or replace function public.derive_owner_from_device()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_owner uuid;
begin
  select owner_id into v_owner from public.devices where id = new.device_id;
  if v_owner is null then
    raise exception 'unknown device %', new.device_id using errcode = '23503';
  end if;
  new.owner_id := v_owner;
  return new;
end;
$$;

create trigger jobs_derive_owner
  before insert on public.jobs
  for each row execute function public.derive_owner_from_device();

create trigger telemetry_derive_owner
  before insert on public.telemetry
  for each row execute function public.derive_owner_from_device();

create trigger mirror_entries_derive_owner
  before insert on public.mirror_entries
  for each row execute function public.derive_owner_from_device();

create trigger device_roots_derive_owner
  before insert on public.device_roots
  for each row execute function public.derive_owner_from_device();
