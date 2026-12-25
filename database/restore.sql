-- Lets backup.py put a backup back. Only needed for a restore: run it in the SQL Editor
-- first, after setup.sql, review.sql and update.sql if the project is new. Safe to re-run.
-- On its own it changes no cards.

begin;

create table if not exists flashcards.restore_staging (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  restore_id uuid not null,
  kind text not null check (kind in ('settings', 'decks', 'note_types', 'notes', 'cards', 'reviews', 'media', 'deleted_decks')),
  row jsonb not null
);
create index if not exists restore_staging_lookup on flashcards.restore_staging (user_id, restore_id, kind);
alter table flashcards.restore_staging enable row level security;
drop policy if exists own_rows on flashcards.restore_staging;
create policy own_rows on flashcards.restore_staging for all to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
revoke all on flashcards.restore_staging from anon, authenticated;
grant select, insert, delete on flashcards.restore_staging to authenticated;

-- After putting rows back with their old numbers, new ones must start above them.
create or replace function flashcards.fix_ids() returns void
language plpgsql security definer set search_path = '' as $$
declare t text;
begin
  foreach t in array array['decks','note_types','notes','cards','reviews'] loop
    execute format('select setval(pg_get_serial_sequence(''flashcards.%1$I'', ''id''), greatest((select coalesce(max(id), 0) from flashcards.%1$I), 1))', t);
  end loop;
end $$;

-- Replaces all cards, decks, history and settings with the staged backup, in one transaction.
create or replace function flashcards.finish_restore(p_restore uuid, p_expected jsonb) returns jsonb
language plpgsql security invoker
set search_path = '' set statement_timeout = '180s' set enable_nestloop = off as $$
declare
  uid uuid := auth.uid();
  got jsonb;
  t text;
  cols text;
begin
  if uid is null then raise exception 'not signed in'; end if;
  select jsonb_object_agg(kind, n) into got from (
    select kind, count(*) n from flashcards.restore_staging where user_id = uid and restore_id = p_restore group by kind) s;
  if got is distinct from p_expected or not coalesce(got ? 'settings', false) then
    raise exception 'staged rows % do not match expected %', got, p_expected;
  end if;

  delete from flashcards.reviews where user_id = uid;
  delete from flashcards.notes where user_id = uid;  -- takes cards with it
  delete from flashcards.note_types where user_id = uid;
  delete from flashcards.decks where user_id = uid;
  delete from flashcards.media where user_id = uid;
  delete from flashcards.deleted_decks where user_id = uid;
  delete from flashcards.settings where user_id = uid;

  foreach t in array array['settings','decks','note_types','notes','cards','reviews','media','deleted_decks'] loop
    -- Only columns the backup has, so ones added since then get their usual starting value.
    select string_agg(quote_ident(k), ', ') into cols
    from (select jsonb_object_keys(row) k from (select row from flashcards.restore_staging
      where user_id = uid and restore_id = p_restore and kind = t limit 1) one) keys
    where k <> 'user_id' and exists (select 1 from information_schema.columns c
      where c.table_schema = 'flashcards' and c.table_name = t and c.column_name = k);
    continue when cols is null;
    execute format('insert into flashcards.%1$I (user_id, %2$s) overriding system value
      select $1, %2$s from (select (jsonb_populate_record(null::flashcards.%1$I, s.row - ''user_id'')).*
        from flashcards.restore_staging s where s.user_id = $1 and s.restore_id = $2 and s.kind = %1$L) r', t, 
      cols) using uid, p_restore;
  end loop;
  -- Files live in a folder named after the login, which is new in a new project.
  update flashcards.media set path = uid || '/' || split_part(path, '/', 2)
  where user_id = uid and split_part(path, '/', 1) <> uid::text;

  perform flashcards.fix_ids();
  delete from flashcards.restore_staging where user_id = uid;
  return jsonb_build_object(
    'decks', (select count(*) from flashcards.decks where user_id = uid),
    'notes', (select count(*) from flashcards.notes where user_id = uid),
    'cards', (select count(*) from flashcards.cards where user_id = uid),
    'reviews', (select count(*) from flashcards.reviews where user_id = uid));
end $$;

revoke execute on function flashcards.fix_ids(), flashcards.finish_restore(uuid, jsonb) from public;
grant execute on function flashcards.fix_ids(), flashcards.finish_restore(uuid, jsonb) to authenticated;
notify pgrst, 'reload schema';

commit;

select 'Ready to restore' as result;
