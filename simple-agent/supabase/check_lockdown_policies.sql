-- Security check part 2 (read-only). Lists every rule that lets a signed-in browser read or change a table.
-- Expect only "SELECT" rules (reading your own office's rows). Any INSERT, UPDATE, DELETE or ALL row: send it to co|op.
select tablename as table_name, policyname as rule, cmd as allows, roles
from pg_policies where schemaname in ('public', 'storage')
order by cmd, tablename;
