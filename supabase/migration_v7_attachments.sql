-- Image attachments for tasks (compressed data-URL objects in a JSON array).
-- Run in Supabase: Project -> SQL Editor -> New query -> paste -> Run.
alter table tasks
  add column if not exists attachments jsonb not null default '[]'::jsonb;
