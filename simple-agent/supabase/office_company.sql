-- Settings > Company and Appearance: the company's details, logo and colors. Run once. Safe to run again.
-- Only the agent server reads or writes these (service key); people in the office see them through it.
alter table public.office_businesses add column if not exists profile jsonb not null default '{}'::jsonb;
alter table public.office_businesses add column if not exists logo text;          -- the picture, base64 (PNG, JPG or WebP)
alter table public.office_businesses add column if not exists logo_mime text;
alter table public.office_businesses add column if not exists logo_v bigint;      -- changes when the logo changes
alter table public.office_businesses add column if not exists delete_requested_at timestamptz;
alter table public.office_businesses drop constraint if exists office_businesses_logo_size;
alter table public.office_businesses add constraint office_businesses_logo_size check (logo is null or length(logo) <= 1500000);
alter table public.office_businesses drop constraint if exists office_businesses_logo_mime;
alter table public.office_businesses add constraint office_businesses_logo_mime check (logo_mime is null or logo_mime in ('image/png', 'image/jpeg', 'image/webp'));

select column_name, data_type from information_schema.columns
where table_name = 'office_businesses' and column_name in ('profile', 'logo', 'logo_mime', 'logo_v', 'delete_requested_at') order by column_name;
