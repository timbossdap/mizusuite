-- ============================================================================
-- v8: generic cloud items for documents, calendar, mail and preferences
-- ============================================================================
-- Tasks already live in public.tasks. This table stores the rest of the user's
-- data (Word documents/preferences, local calendar events/notes/birthdays,
-- feeds, local mail, projects/labels and UI settings) as per-user JSON rows.
--
-- Safe to re-run.

create table if not exists public.cloud_items (
  user_id    uuid not null references auth.users (id) on delete cascade,
  collection text not null,
  item_id    text not null,
  payload    jsonb,
  updated_at timestamptz not null default now(),
  deleted    boolean not null default false,
  primary key (user_id, collection, item_id)
);

create index if not exists cloud_items_user_collection_idx
  on public.cloud_items (user_id, collection);

alter table public.cloud_items enable row level security;

drop policy if exists "cloud_items own rows" on public.cloud_items;
create policy "cloud_items own rows"
  on public.cloud_items
  for all
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

grant select, insert, update, delete on public.cloud_items to authenticated;

notify pgrst, 'reload schema';
