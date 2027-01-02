-- Office memory: short facts co|op learns (or is told) about an office. Run once in Supabase -> SQL Editor,
-- after office.sql. Safe to run again.
--
-- A learned fact waits for the owner; only approved ones reach the AI. When a fact is turned down or forgotten its
-- words are erased and only a one-way code stays, so it isn't suggested again. Nobody signed in reads this table
-- directly: the agent server (service key) does all reads and writes, and checks who's asking.
create table if not exists public.office_memory (
  id          uuid primary key,
  ts          timestamptz not null default now(),
  chat_id     text not null references public.office_businesses (chat_id) on delete cascade,
  key         text not null check (length(key) = 64),
  user_id     uuid,
  email       citext,
  kind        text not null check (kind in ('office', 'person', 'client', 'tool', 'file', 'habit')),
  about       text check (about is null or length(about) between 1 and 60),
  fact        text check (fact is null or length(fact) between 3 and 200),
  link_to     text check (link_to is null or length(link_to) <= 60),
  link_kind   text check (link_kind is null or link_kind in ('office', 'person', 'client', 'tool', 'file', 'habit')),
  link_how    text check (link_how is null or length(link_how) <= 24),
  source      text not null check (source in ('task', 'chat', 'added')),
  source_note text check (source_note is null or length(source_note) <= 60),
  status      text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  uses        integer not null default 0,
  reviewed_at timestamptz,
  reviewed_by citext,
  unique (chat_id, key),
  check (status = 'rejected' or (about is not null and fact is not null))
);
create index if not exists office_memory_chat_status_ts on public.office_memory (chat_id, status, ts desc);
alter table public.office_memory enable row level security;
revoke all on public.office_memory from anon, authenticated;
-- since Oct 30, 2026 Supabase gives new tables no access at all by default, so the agent server needs its own yes
grant select, insert, update, delete on public.office_memory to service_role;

select relname, relrowsecurity as locked from pg_class where relname = 'office_memory';  -- should say true
