-- Realtime dispatch and the mirror storage bucket.

-- Realtime is what makes a job feel instant instead of arriving on the next
-- poll. The agent still polls on a slow interval as a backstop, because a
-- websocket that silently dies would otherwise strand every queued job.
alter publication supabase_realtime add table public.jobs;
alter publication supabase_realtime add table public.devices;
alter publication supabase_realtime add table public.mirror_entries;

-- Realtime respects RLS for authenticated subscribers, but only if the table
-- sends enough of the row to evaluate the policy.
alter table public.jobs replica identity full;
alter table public.mirror_entries replica identity full;

-- ---------------------------------------------------------------------------
-- Storage
-- ---------------------------------------------------------------------------

-- Private bucket. 50 MB per object keeps a single accidental upload from
-- consuming the whole 1 GB free-tier allowance.
insert into storage.buckets (id, name, public, file_size_limit)
values ('device-mirror', 'device-mirror', false, 52428800)
on conflict (id) do nothing;

-- Object keys are `{device_id}/{root_id}/{relative path}`, so the first path
-- segment identifies the owning device and can be checked against the caller.
create policy mirror_objects_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'device-mirror'
    and exists (
      select 1 from public.devices d
       where d.id::text = (storage.foldername(name))[1]
         and d.owner_id = auth.uid()
    )
  );

create policy mirror_objects_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'device-mirror'
    and exists (
      select 1 from public.devices d
       where d.id::text = (storage.foldername(name))[1]
         and d.owner_id = auth.uid()
    )
  );

create policy mirror_objects_update on storage.objects
  for update to authenticated
  using (
    bucket_id = 'device-mirror'
    and exists (
      select 1 from public.devices d
       where d.id::text = (storage.foldername(name))[1]
         and d.owner_id = auth.uid()
    )
  );

create policy mirror_objects_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'device-mirror'
    and exists (
      select 1 from public.devices d
       where d.id::text = (storage.foldername(name))[1]
         and d.owner_id = auth.uid()
    )
  );
