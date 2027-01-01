-- Profile pictures and colors, and a cleanup of the activity log. Run once in Supabase -> SQL Editor. Safe to run again.
alter table public.office_members add column if not exists color text;
alter table public.office_members add column if not exists photo text;       -- a small square picture, base64
alter table public.office_members add column if not exists photo_mime text;
alter table public.office_members drop constraint if exists office_members_photo_size;
alter table public.office_members add constraint office_members_photo_size check (photo is null or length(photo) <= 300000);

-- Older log entries kept a preview of the words the AI wrote. Keep only what kind of step it was.
update public.office_activity a set steps = (
  select jsonb_agg(case
    when s->>'what' ~ '^Add to this Word document' then jsonb_set(s, '{what}', '"Add text to this Word document"')
    when s->>'what' ~ '^Change in this Word document' then jsonb_set(s, '{what}', '"Change text in this Word document"')
    when s->>'what' ~ '^Write to this (Google Sheet|Excel workbook)' then jsonb_set(s, '{what}', to_jsonb(substring(s->>'what' from '^Write to this (?:Google Sheet|Excel workbook)(?:, tab “[^”]*”)?(?:, [A-Z]{1,3}[0-9]+(?::[A-Z]{1,3}[0-9]+)?)?')))
    when s->>'what' ~ '^(Save a Gmail draft|Add to your calendar|Open a new (Outlook )?(email|event)|Open a new calendar event)' then jsonb_set(s, '{what}', to_jsonb(substring(s->>'what' from '^(?:Save a Gmail draft|Add to your calendar|Open a new (?:Outlook )?(?:email|event)|Open a new calendar event)')))
    else s end order by n)
  from jsonb_array_elements(a.steps) with ordinality as t(s, n))
where jsonb_typeof(a.steps) = 'array' and a.steps::text ~ '(this Word document|Write to this |Gmail draft|your calendar|Open a new )';

select count(*) filter (where steps::text ~ 'Add to this Word document|Change in this Word document') as still_has_text from public.office_activity;
