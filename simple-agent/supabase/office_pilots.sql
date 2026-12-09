-- Free 30-day pilots (pilots.js). Run once in Supabase -> SQL Editor, AFTER inquiries.sql and office_billing.sql.
-- Safe to run again.

-- which office a pilot request turned into
alter table public.inquiries add column if not exists chat_id text;

-- when the owner was told: 7 days left, ended, and "delete now?" (each note goes out once)
alter table public.office_billing add column if not exists pilot_warned_at        timestamptz;
alter table public.office_billing add column if not exists pilot_ended_at         timestamptz;
alter table public.office_billing add column if not exists pilot_delete_asked_at  timestamptz;

-- finding pilots quickly: trialing rows with no Stripe subscription behind them
create index if not exists office_billing_pilots on public.office_billing (current_period_end)
  where status = 'trialing' and stripe_subscription_id is null;
