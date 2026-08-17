-- Row-level security.
--
-- The desktop agent authenticates as the owning user through Supabase Auth and
-- operates under exactly these policies. It is never given a service_role key:
-- that key bypasses RLS entirely, and a file on a laptop is not a good place to
-- keep something that grants unrestricted access to every row in the project.
-- See docs/SECURITY.md.

alter table public.devices        alter column owner_id set default auth.uid();
alter table public.device_roots   alter column owner_id set default auth.uid();
alter table public.jobs           alter column owner_id set default auth.uid();
alter table public.telemetry      alter column owner_id set default auth.uid();
alter table public.mirror_entries alter column owner_id set default auth.uid();
alter table public.events         alter column owner_id set default auth.uid();

alter table public.devices        enable row level security;
alter table public.device_roots   enable row level security;
alter table public.jobs           enable row level security;
alter table public.telemetry      enable row level security;
alter table public.mirror_entries enable row level security;
alter table public.events         enable row level security;

-- ---------------------------------------------------------------------------
-- devices
-- ---------------------------------------------------------------------------

create policy devices_select on public.devices
  for select using (owner_id = auth.uid());

create policy devices_insert on public.devices
  for insert with check (owner_id = auth.uid());

create policy devices_update on public.devices
  for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create policy devices_delete on public.devices
  for delete using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- device_roots
-- ---------------------------------------------------------------------------

create policy device_roots_select on public.device_roots
  for select using (owner_id = auth.uid());

create policy device_roots_insert on public.device_roots
  for insert with check (owner_id = auth.uid());

create policy device_roots_update on public.device_roots
  for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create policy device_roots_delete on public.device_roots
  for delete using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- jobs
-- ---------------------------------------------------------------------------

create policy jobs_select on public.jobs
  for select using (owner_id = auth.uid());

-- Jobs the catalog marks as requiresConfirmation must arrive already confirmed.
-- Enforced here as well as in the UI so a direct API call cannot skip the
-- prompt for a destructive action.
create policy jobs_insert on public.jobs
  for insert with check (
    owner_id = auth.uid()
    and status = 'queued'
    and attempts = 0
    and expires_at > now()
    and expires_at < now() + interval '24 hours'
    and (
      kind not in ('backup.run', 'hardware.usb.reenumerate', 'hardware.device.rescan')
      or confirmed = true
    )
  );

create policy jobs_update on public.jobs
  for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create policy jobs_delete on public.jobs
  for delete using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- telemetry
-- ---------------------------------------------------------------------------

create policy telemetry_select on public.telemetry
  for select using (owner_id = auth.uid());

create policy telemetry_insert on public.telemetry
  for insert with check (owner_id = auth.uid());

create policy telemetry_delete on public.telemetry
  for delete using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- mirror_entries
-- ---------------------------------------------------------------------------

create policy mirror_entries_select on public.mirror_entries
  for select using (owner_id = auth.uid());

create policy mirror_entries_insert on public.mirror_entries
  for insert with check (owner_id = auth.uid());

create policy mirror_entries_update on public.mirror_entries
  for update using (owner_id = auth.uid()) with check (owner_id = auth.uid());

create policy mirror_entries_delete on public.mirror_entries
  for delete using (owner_id = auth.uid());

-- ---------------------------------------------------------------------------
-- events
-- ---------------------------------------------------------------------------

create policy events_select on public.events
  for select using (owner_id = auth.uid());

create policy events_insert on public.events
  for insert with check (owner_id = auth.uid());

-- Deliberately no update policy: the audit log is append-only for clients.
create policy events_delete on public.events
  for delete using (owner_id = auth.uid());
