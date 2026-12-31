-- Contact and demo forms on the website. Run once in Supabase -> SQL Editor. Safe to run again.
alter table public.inquiries drop constraint if exists inquiries_kind_check;
alter table public.inquiries add constraint inquiries_kind_check check (kind in ('apply', 'invest', 'pilot', 'personal', 'demo', 'contact'));
