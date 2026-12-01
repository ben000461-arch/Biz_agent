-- Agent extension check-ins (heartbeat). Run once in Supabase → SQL Editor. Safe to run again.
-- The extension checks in every few minutes while Chrome is open (its version and a hash of a random install
-- code, nothing about browsing). Removing it opens a "goodbye" link that sets ext_removed_at. Only the agent
-- server (service key) reads or writes these columns.
alter table public.office_members add column if not exists ext_seen_at timestamptz;
alter table public.office_members add column if not exists ext_version text;
alter table public.office_members add column if not exists ext_key_hash text;
alter table public.office_members add column if not exists ext_removed_at timestamptz;
create index if not exists office_members_ext_key_hash on public.office_members (ext_key_hash) where ext_key_hash is not null;

-- check: should list the four new columns
select column_name, data_type from information_schema.columns
where table_name = 'office_members' and column_name like 'ext_%' order by column_name;
