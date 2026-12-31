-- Personal accounts (personal.js): Personal Free and Personal Plus. Run once. Safe to run again.
-- Paste into Supabase -> SQL Editor -> Run.
alter table public.office_billing drop constraint if exists office_billing_plan_check;
alter table public.office_billing add constraint office_billing_plan_check
  check (plan is null or plan in ('cloud', 'managed', 'local', 'personal', 'personal_plus'));

alter table public.tenant_plans drop constraint if exists tenant_plans_plan_check;
alter table public.tenant_plans add constraint tenant_plans_plan_check
  check (plan in ('trial', 'starter', 'pro', 'business', 'pilot', 'personal', 'personal_plus', 'frozen'));

select conname, pg_get_constraintdef(oid) from pg_constraint where conname in ('office_billing_plan_check', 'tenant_plans_plan_check');

-- personal account requests from the website's sign-up dialog (Personal tab)
alter table public.inquiries drop constraint if exists inquiries_kind_check;
alter table public.inquiries add constraint inquiries_kind_check check (kind in ('apply', 'invest', 'pilot', 'personal', 'demo', 'contact'));
alter table public.inquiries add column if not exists chat_id text;
