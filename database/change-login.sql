-- Gives the flashcards to a different login, before any cards are imported.
-- Before running: put the new login's email in owner_email below.
-- It only changes the flashcards' own access rules, and nothing if it fails.

begin;

do $$
declare
  owner_email text := 'NEW-LOGIN-EMAIL';
  owner uuid;
  t text;
begin
  begin
    select id into strict owner from auth.users where lower(email) = lower(owner_email);
  exception when no_data_found or too_many_rows then
    raise exception 'Need exactly one login with the email "%". Nothing was changed.', owner_email;
  end;
  if exists (select 1 from flashcards.notes) or exists (select 1 from flashcards.media)
     or exists (select 1 from storage.objects where bucket_id = 'flashcards-media') then
    raise exception 'There are already cards or files here, and they belong to the old login. Nothing was changed.';
  end if;

  foreach t in array array['settings','decks','note_types','notes','cards','reviews','media','import_staging'] loop
    execute format('drop policy owner_only on flashcards.%I', t);
    execute format('create policy owner_only on flashcards.%1$I for all to authenticated
      using (user_id = %2$L and user_id = (select auth.uid()))
      with check (user_id = %2$L and user_id = (select auth.uid()))', t, owner);
  end loop;

  drop policy flashcards_owner on storage.objects;
  drop policy flashcards_block_others on storage.objects;
  execute format('create policy flashcards_owner on storage.objects for all to authenticated
    using (bucket_id = ''flashcards-media'' and (select auth.uid()) = %1$L and (storage.foldername(name))[1] = %1$L)
    with check (bucket_id = ''flashcards-media'' and (select auth.uid()) = %1$L and (storage.foldername(name))[1] = %1$L)', owner);
  execute format('create policy flashcards_block_others on storage.objects as restrictive for all to public
    using (bucket_id <> ''flashcards-media'' or coalesce((select auth.uid()) = %1$L, false))
    with check (bucket_id <> ''flashcards-media'' or coalesce((select auth.uid()) = %1$L, false))', owner);
end $$;

commit;
