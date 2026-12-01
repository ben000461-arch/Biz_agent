-- Office plans v2: Connect (cloud), Managed (per person), Private (local). Run once after office_billing.sql.
-- Paste into Supabase -> SQL Editor -> Run. Safe to run again.
alter table public.office_billing add column if not exists seats integer check (seats is null or seats between 0 and 500);
alter table public.office_billing drop constraint if exists office_billing_plan_check;
alter table public.office_billing add constraint office_billing_plan_check check (plan is null or plan in ('cloud', 'managed', 'local'));

select column_name, data_type from information_schema.columns where table_name = 'office_billing' and column_name in ('plan', 'seats');
