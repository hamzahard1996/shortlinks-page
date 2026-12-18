-- Scale hardening for mol-lqahwa
-- Safe to run on a live project: tables are small, every change is additive
-- or a CREATE OR REPLACE that keeps the same signature and grants.

------------------------------------------------------------------------------
-- 1. Indexes that match the queries the client actually sends
------------------------------------------------------------------------------

-- Incremental pull: WHERE updated_at > $1 ORDER BY updated_at, key  (RLS adds user_id = uid)
-- The old (user_id, updated_at) index cannot serve the tie-break on key.
create index if not exists app_docs_user_updated_key
  on public.app_docs (user_id, updated_at, key);
drop index if exists public.app_docs_user_updated;

-- Full load: WHERE deleted = false ORDER BY key  (RLS adds user_id = uid)
-- Partial index skips tombstones, so users with many deletions stay fast.
create index if not exists app_docs_user_live_key
  on public.app_docs (user_id, key) where not deleted;

-- Foreign keys flagged by the Supabase performance advisor.
create index if not exists activation_codes_used_by_idx    on public.activation_codes (used_by);
create index if not exists activation_codes_created_by_idx on public.activation_codes (created_by);

------------------------------------------------------------------------------
-- 2. ensure_sub: read first, write only once
--    my_status() and redeem_code() call it on every request. Before this, every
--    call generated a new shop code (random bytes + lookup) and ran an INSERT.
------------------------------------------------------------------------------
create or replace function private.ensure_sub(uid uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
begin
  if exists (select 1 from public.subscriptions where user_id = uid) then return; end if;
  insert into public.subscriptions(user_id, shop_code) values (uid, private.new_shop_code())
  on conflict (user_id) do nothing;
end $function$;

------------------------------------------------------------------------------
-- 3. Account quota without a full scan
--    check_quota() summed pg_column_size over ALL of a user's docs on every sync
--    (up to 400,000 rows for a paid shop). A per-user counter kept by a trigger
--    turns that into a single-row read.
------------------------------------------------------------------------------
create table if not exists private.doc_usage (
  user_id uuid primary key,
  bytes   bigint not null default 0,
  docs    bigint not null default 0
);
alter table private.doc_usage enable row level security;  -- no policies: internal only

create or replace function private.track_doc_usage()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare db bigint := 0; dc bigint := 0; uid uuid;
begin
  if tg_op in ('INSERT','UPDATE') then db := db + pg_column_size(new.data); uid := new.user_id; end if;
  if tg_op in ('UPDATE','DELETE') then db := db - pg_column_size(old.data); uid := coalesce(uid, old.user_id); end if;
  if tg_op = 'INSERT' then dc := 1; elsif tg_op = 'DELETE' then dc := -1; end if;
  insert into private.doc_usage as u (user_id, bytes, docs) values (uid, db, dc)
    on conflict (user_id) do update set bytes = u.bytes + excluded.bytes, docs = u.docs + excluded.docs;
  return null;
end $function$;

drop trigger if exists app_docs_usage on public.app_docs;
create trigger app_docs_usage after insert or update of data or delete on public.app_docs
  for each row execute function private.track_doc_usage();

-- Backfill from current data (same definition check_quota used: all rows).
insert into private.doc_usage (user_id, bytes, docs)
  select user_id, coalesce(sum(pg_column_size(data)), 0), count(*) from public.app_docs group by user_id
on conflict (user_id) do update set bytes = excluded.bytes, docs = excluded.docs;

create or replace function private.check_quota(uid uuid)
 returns void
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare b bigint; c bigint; is_paid boolean;
begin
  select coalesce(u.bytes, 0), coalesce(u.docs, 0) into b, c from private.doc_usage u where u.user_id = uid;
  select coalesce(s.paid_until, '-infinity') > now() into is_paid from public.subscriptions s where s.user_id = uid;
  if coalesce(b, 0) > (case when is_paid then 100 else 15 end) * 1048576::bigint
     or coalesce(c, 0) > (case when is_paid then 400000 else 60000 end) then
    raise exception 'account_full' using errcode = '54000'; end if;
end $function$;

------------------------------------------------------------------------------
-- 4. Nightly cleanup of old tombstones and idempotency records
--    sync_docs() already cleans up for the user who is syncing; shops that stop
--    syncing never got cleaned. This job covers everyone.
------------------------------------------------------------------------------
create or replace function private.purge_old_data()
 returns void
 language sql
 security definer
 set search_path to ''
as $function$
  delete from public.app_docs  where deleted and updated_at < now() - interval '30 days';
  delete from private.sync_ops where created_at < now() - interval '7 days';
$function$;
revoke all on function private.purge_old_data() from public, anon, authenticated;

create extension if not exists pg_cron;
select cron.unschedule(jobid) from cron.job where jobname = 'purge-old-data';
select cron.schedule('purge-old-data', '17 3 * * *', $$select private.purge_old_data()$$);
-- keep pg_cron's own run log short
select cron.unschedule(jobid) from cron.job where jobname = 'purge-cron-history';
select cron.schedule('purge-cron-history', '27 3 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '7 days'$$);

------------------------------------------------------------------------------
-- 5. Defence in depth: the private schema has no grants to anon/authenticated
--    today, but RLS makes nadix_admins safe even if that ever changes.
--    SECURITY DEFINER functions (is_admin) are unaffected.
------------------------------------------------------------------------------
alter table private.nadix_admins enable row level security;
