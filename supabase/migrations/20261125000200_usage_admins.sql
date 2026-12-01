-- Dashboard admins stored in the database, so access can be granted or revoked with SQL:
--   insert into usage_private.admins(user_id) select id from auth.users where email = '...';
--   delete from usage_private.admins where user_id = '...';
-- The API checks this table in addition to the DASHBOARD_ADMIN_USER_IDS environment variable.
-- Only roles that can already write to the database can change it: it is not reachable
-- from the browser (RLS enabled, no policies, all privileges revoked from app roles).
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';

create table usage_private.admins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  added_at timestamptz not null default now()
);
alter table usage_private.admins enable row level security;
revoke all on usage_private.admins from public, anon, authenticated;

create function public.usage_is_admin(actor_in uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists(select 1 from usage_private.admins where user_id = actor_in)
$$;

revoke all on function public.usage_is_admin(uuid) from public, anon, authenticated;
grant execute on function public.usage_is_admin(uuid) to service_role;

notify pgrst, 'reload schema';
commit;
