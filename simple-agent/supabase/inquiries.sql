-- Website forms: Team page applications, investor interest and free-pilot requests.
-- Run once in Supabase -> SQL Editor. Only the server (service key) reads or writes this table:
-- RLS is on with no policies, so the public anon key can do nothing with it.
create table if not exists public.inquiries (
  id          bigint generated always as identity primary key,
  kind        text not null check (kind in ('apply', 'invest', 'pilot')),
  role        text check (role in ('sales', 'marketing', 'setup', 'advisor')),
  name        text not null check (char_length(name) between 2 and 80),
  email       text not null check (char_length(email) <= 120),
  phone       text check (char_length(phone) <= 30),
  link        text check (char_length(link) <= 200),
  firm        text check (char_length(firm) <= 100),
  amount      text check (amount in ('under-25k', '25k-100k', '100k-plus', 'unsure')),
  team_size   text check (team_size in ('1-5', '6-15', '16-50', '50-plus')),
  message     text check (char_length(message) <= 1500),
  status      text not null default 'new' check (status in ('new', 'replied', 'closed')),
  created_at  timestamptz not null default now()
);
alter table public.inquiries enable row level security;
revoke all on public.inquiries from anon, authenticated;
create index if not exists inquiries_created_idx on public.inquiries (created_at desc);
