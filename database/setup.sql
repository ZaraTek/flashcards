-- Adds the flashcards to a Supabase project that another app already uses.
-- Before running: find owner_email below and put in your login's email.
--
-- Everything goes in its own "flashcards" schema and "flashcards-media" bucket.
-- The only addition to anything shared is two rules on storage.objects, and both
-- concern that bucket alone. It is all or nothing: on any error, including the
-- schema or bucket already existing, nothing is changed.

begin;

create schema flashcards;
grant usage on schema flashcards to authenticated;

create table flashcards.settings (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  timezone text not null,
  rollover_hour smallint not null default 4 check (rollover_hour between 0 and 23),
  desired_retention real not null default 0.9 check (desired_retention between 0.7 and 0.99),
  fsrs_params real[],                 -- null means the FSRS defaults
  learning_steps_min real[] not null default '{1,10}',
  relearning_steps_min real[] not null default '{10}',
  max_interval_days integer not null default 36500
);

create table flashcards.decks (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null,                 -- "Parent::Child", as in Anki
  anki_id bigint,
  new_per_day integer not null default 20,
  reviews_per_day integer not null default 9999,
  unique (user_id, name),
  unique (user_id, anki_id)
);

create table flashcards.note_types (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  name text not null,
  anki_id bigint,
  field_names text[] not null,
  templates jsonb not null,           -- original Anki designs, for reference; never executed
  css text not null default '',
  unique (user_id, anki_id)
);

create table flashcards.notes (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  note_type_id bigint not null references flashcards.note_types,
  source text not null default 'app' check (source in ('app', 'anki')),
  anki_id bigint,
  fields jsonb not null,              -- {"Front": "<html>", ...}
  tags text[] not null default '{}',
  created_at timestamptz not null default now(),
  unique (user_id, anki_id)
);

create table flashcards.cards (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  note_id bigint not null references flashcards.notes on delete cascade,
  deck_id bigint not null references flashcards.decks,
  template_ord smallint not null default 0,
  anki_id bigint,
  state text not null default 'new' check (state in ('new', 'learning', 'review', 'relearning')),
  suspended boolean not null default false,
  new_position bigint,
  due_at timestamptz,                 -- learning steps within a day
  due_on date,                        -- everything scheduled by day
  interval_days integer not null default 0,
  steps_left smallint not null default 0,
  stability real,
  difficulty real,
  last_review_at timestamptz,
  reps integer not null default 0,
  lapses integer not null default 0,
  unique (user_id, anki_id),
  check (state = 'new' or due_at is not null or due_on is not null)
);
create index on flashcards.cards (deck_id, state);
create index on flashcards.cards (note_id);
create index on flashcards.cards (user_id, due_on);
create index on flashcards.notes (note_type_id);

create table flashcards.reviews (
  id bigint generated always as identity primary key,
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  card_id bigint references flashcards.cards on delete cascade,  -- null: card was deleted in Anki
  anki_id bigint,
  reviewed_at timestamptz not null default now(),
  rating smallint not null check (rating between 0 and 4),   -- 0: rescheduled by hand
  kind smallint not null,             -- Anki's codes: 0 learn, 1 review, 2 relearn, 3 filtered, 4 manual, 5 rescheduled
  interval integer not null default 0,       -- days, or negative seconds, as in Anki
  last_interval integer not null default 0,
  duration_ms integer not null default 0,
  unique (user_id, anki_id)
);
create index on flashcards.reviews (card_id);
create index on flashcards.reviews (user_id, reviewed_at);

create table flashcards.media (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  filename text not null,             -- the name cards refer to
  path text not null,                 -- where it lives in the private "flashcards-media" bucket
  sha1 text not null,
  bytes integer not null,
  primary key (user_id, filename)
);

create table flashcards.import_staging (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  import_id uuid not null,
  kind text not null check (kind in ('settings', 'decks', 'note_types', 'notes', 'cards', 'reviews')),
  row jsonb not null
);
create index on flashcards.import_staging (user_id, import_id, kind);

-- Only the owner's login gets in, even though other people may have accounts in
-- this project. The owner's id is written into every rule.
do $$
declare
  owner_email text := 'YOUR-LOGIN-EMAIL';
  owner uuid;
  t text;
begin
  begin
    select id into strict owner from auth.users where lower(email) = lower(owner_email);
  exception when no_data_found or too_many_rows then
    raise exception 'Need exactly one login with the email "%". Nothing was changed.', owner_email;
  end;

  foreach t in array array['settings','decks','note_types','notes','cards','reviews','media','import_staging'] loop
    execute format('alter table flashcards.%I enable row level security', t);
    execute format('create policy owner_only on flashcards.%1$I for all to authenticated
      using (user_id = %2$L and user_id = (select auth.uid()))
      with check (user_id = %2$L and user_id = (select auth.uid()))', t, owner);
    execute format('grant select, insert, update, delete on flashcards.%I to authenticated', t);
  end loop;

  -- Audio and images, in a folder named after the owner's id. The first rule lets
  -- the owner in. The second blocks everyone else even if the other app has a
  -- broad rule such as "signed-in users can read all files"; it ignores other buckets.
  insert into storage.buckets (id, name, public) values ('flashcards-media', 'flashcards-media', false);
  execute format('create policy flashcards_owner on storage.objects for all to authenticated
    using (bucket_id = ''flashcards-media'' and (select auth.uid()) = %1$L and (storage.foldername(name))[1] = %1$L)
    with check (bucket_id = ''flashcards-media'' and (select auth.uid()) = %1$L and (storage.foldername(name))[1] = %1$L)', owner);
  execute format('create policy flashcards_block_others on storage.objects as restrictive for all to public
    using (bucket_id <> ''flashcards-media'' or coalesce((select auth.uid()) = %1$L, false))
    with check (bucket_id <> ''flashcards-media'' or coalesce((select auth.uid()) = %1$L, false))', owner);
end $$;

-- Replaces everything that came from Anki with the staged import, in one
-- transaction. Notes and cards made in the app, and settings, are kept.
-- Nested loops are off because freshly loaded rows have no statistics yet, and
-- the planner would otherwise compare every row with every other.
create function flashcards.finish_import(p_import uuid, p_expected jsonb) returns jsonb
language plpgsql security invoker
set search_path = '' set statement_timeout = '180s' set enable_nestloop = off as $$
declare
  uid uuid := auth.uid();
  got jsonb;
begin
  if uid is null then raise exception 'not signed in'; end if;

  -- A dropped or repeated upload must stop here, before anything is removed.
  select jsonb_object_agg(kind, n) into got from (
    select kind, count(*) n from flashcards.import_staging
    where user_id = uid and import_id = p_import group by kind) s;
  if got is distinct from p_expected then
    raise exception 'staged rows % do not match expected %', got, p_expected;
  end if;

  delete from flashcards.reviews where user_id = uid and anki_id is not null;
  delete from flashcards.notes where user_id = uid and source = 'anki';  -- takes cards and trial reviews with it

  insert into flashcards.settings (user_id, timezone, rollover_hour, desired_retention, fsrs_params,
      learning_steps_min, relearning_steps_min, max_interval_days)
  select uid, r.timezone, r.rollover_hour, r.desired_retention, r.fsrs_params,
      r.learning_steps_min, r.relearning_steps_min, r.max_interval_days
  from flashcards.import_staging s, jsonb_populate_record(null::flashcards.settings, s.row) r
  where s.user_id = uid and s.import_id = p_import and s.kind = 'settings'
  on conflict (user_id) do nothing;

  -- Decks keep their id across imports, so app-made cards stay where they are.
  update flashcards.decks d set name = s.row->>'name' from flashcards.import_staging s
  where s.user_id = uid and s.import_id = p_import and s.kind = 'decks'
    and d.user_id = uid and d.anki_id = (s.row->>'anki_id')::bigint and d.name <> s.row->>'name';
  insert into flashcards.decks (user_id, name, anki_id, new_per_day, reviews_per_day)
  select uid, s.row->>'name', (s.row->>'anki_id')::bigint,
      (s.row->>'new_per_day')::int, (s.row->>'reviews_per_day')::int
  from flashcards.import_staging s
  where s.user_id = uid and s.import_id = p_import and s.kind = 'decks'
  on conflict (user_id, name) do update set anki_id = excluded.anki_id;

  insert into flashcards.note_types (user_id, name, anki_id, field_names, templates, css)
  select uid, r.name, r.anki_id, r.field_names, r.templates, r.css
  from flashcards.import_staging s, jsonb_populate_record(null::flashcards.note_types, s.row) r
  where s.user_id = uid and s.import_id = p_import and s.kind = 'note_types'
  on conflict (user_id, anki_id) do update set name = excluded.name,
    field_names = excluded.field_names, templates = excluded.templates, css = excluded.css;

  insert into flashcards.notes (user_id, note_type_id, source, anki_id, fields, tags, created_at)
  select uid, t.id, 'anki', r.anki_id, r.fields, r.tags, r.created_at
  from flashcards.import_staging s
  cross join lateral jsonb_populate_record(null::flashcards.notes, s.row) r
  left join flashcards.note_types t on t.user_id = uid and t.anki_id = (s.row->>'note_type_anki_id')::bigint
  where s.user_id = uid and s.import_id = p_import and s.kind = 'notes';

  insert into flashcards.cards (user_id, note_id, deck_id, template_ord, anki_id, state, suspended, new_position,
      due_at, due_on, interval_days, steps_left, stability, difficulty, last_review_at, reps, lapses)
  select uid, n.id, d.id, r.template_ord, r.anki_id, r.state, r.suspended, r.new_position,
      r.due_at, r.due_on, r.interval_days, r.steps_left, r.stability, r.difficulty, r.last_review_at, r.reps, r.lapses
  from flashcards.import_staging s
  cross join lateral jsonb_populate_record(null::flashcards.cards, s.row) r
  left join flashcards.notes n on n.user_id = uid and n.anki_id = (s.row->>'note_anki_id')::bigint
  left join flashcards.decks d on d.user_id = uid and d.anki_id = (s.row->>'deck_anki_id')::bigint
  where s.user_id = uid and s.import_id = p_import and s.kind = 'cards';

  insert into flashcards.reviews (user_id, card_id, anki_id, reviewed_at, rating, kind, interval, last_interval, duration_ms)
  select uid, c.id, r.anki_id, r.reviewed_at, r.rating, r.kind, r.interval, r.last_interval, r.duration_ms
  from flashcards.import_staging s
  cross join lateral jsonb_populate_record(null::flashcards.reviews, s.row) r
  left join flashcards.cards c on c.user_id = uid and c.anki_id = (s.row->>'card_anki_id')::bigint
  where s.user_id = uid and s.import_id = p_import and s.kind = 'reviews';

  -- Decks deleted in Anki go too, unless they hold app-made cards.
  delete from flashcards.decks d where d.user_id = uid and d.anki_id is not null
    and not exists (select 1 from flashcards.cards c where c.deck_id = d.id)
    and not exists (select 1 from flashcards.import_staging s where s.user_id = uid and s.import_id = p_import
      and s.kind = 'decks' and (s.row->>'anki_id')::bigint = d.anki_id);

  delete from flashcards.import_staging where user_id = uid;

  return jsonb_build_object(
    'notes', (select count(*) from flashcards.notes where user_id = uid and source = 'anki'),
    'cards', (select count(*) from flashcards.cards where user_id = uid and anki_id is not null),
    'reviews', (select count(*) from flashcards.reviews where user_id = uid and anki_id is not null));
end $$;

-- Per-deck counts before daily limits. The caller supplies its own study day.
create function flashcards.deck_counts(p_today date, p_now timestamptz default now())
returns table (deck_id bigint, name text, new_count bigint, learning_count bigint, due_count bigint, total bigint)
language sql stable security invoker set search_path = '' as $$
  select d.id, d.name,
    count(c.id) filter (where c.state = 'new' and not c.suspended),
    count(c.id) filter (where c.state in ('learning', 'relearning') and not c.suspended
      and (c.due_at <= p_now or c.due_on <= p_today)),
    count(c.id) filter (where c.state = 'review' and not c.suspended and c.due_on <= p_today),
    count(c.id)
  from flashcards.decks d left join flashcards.cards c on c.deck_id = d.id
  group by d.id order by d.name;
$$;

revoke execute on function flashcards.finish_import(uuid, jsonb), flashcards.deck_counts(date, timestamptz) from public;
grant execute on function flashcards.finish_import(uuid, jsonb), flashcards.deck_counts(date, timestamptz) to authenticated;

commit;
