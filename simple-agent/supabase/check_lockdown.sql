-- Security check (read-only; changes nothing). Paste into Supabase -> SQL Editor -> Run.
-- 1) Every table should say locked = true. Any "false" row is open to the browser key: send it to co|op.
select tablename as table_name, rowsecurity as locked
from pg_tables where schemaname = 'public'
order by rowsecurity, tablename;
