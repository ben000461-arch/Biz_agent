-- Office AI plans: which plan each office is on, as Stripe last told us.
-- Paste into Supabase -> SQL Editor -> Run (same project as office.sql). Safe to run again.
-- Only the agent server writes here (service key, after checking Stripe's signature). The website can't read
-- or write it directly: the dashboard asks the agent server, which only answers people in that office.
create table if not exists public.office_billing (
  chat_id                text primary key references public.office_businesses (chat_id) on delete cascade,
  stripe_customer_id     text,
  stripe_subscription_id text,
  status                 text,             -- Stripe's word: active, trialing, past_due, canceled, ...
  plan                   text check (plan is null or plan in ('cloud', 'managed', 'local')),
  seats                  integer check (seats is null or seats between 0 and 500),   -- Managed: people on the bill
  current_period_end     timestamptz,
  cancel_at_end          boolean not null default false,
  setup_paid_at          timestamptz,      -- local model: when the one-time setup was paid (schedule the install)
  updated_at             timestamptz not null default now()
);
create index if not exists office_billing_customer on public.office_billing (stripe_customer_id);
alter table public.office_billing enable row level security;   -- no policies: nobody but the server
revoke all on public.office_billing from anon, authenticated;

select column_name, data_type from information_schema.columns where table_name = 'office_billing' order by ordinal_position;
