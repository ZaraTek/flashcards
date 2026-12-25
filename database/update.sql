-- Daily limits and goals, deck changes, AI settings, quick add, stats and Browse. Run in the SQL Editor
-- after review.sql, as is. Run it again whenever this file changes: that's safe.
-- It only touches the "flashcards" schema, keeps every card and review, and changes
-- nothing if it fails.
--
-- A deck's limits, for new cards and for reviews, cover its subdecks too, however they are
-- opened. For new cards 9999 or more, as Anki stores it, means no limit. Archiving a deck hides its subdecks as well.

begin;

alter table flashcards.decks add column if not exists archived boolean not null default false;
alter table flashcards.decks add column if not exists add_style text check (add_style in ('english', 'turkish', 'idea'));
-- Not Anki's own review limit (reviews_per_day), which this app has never applied.
alter table flashcards.decks add column if not exists review_limit integer check (review_limit >= 0);
alter table flashcards.decks add column if not exists daily_goal integer check (daily_goal > 0);
alter table flashcards.settings add column if not exists daily_goal integer check (daily_goal > 0);
alter table flashcards.notes add column if not exists request_id uuid unique;

-- How many cards in each deck were studied for the first time today.
create or replace function flashcards.new_today(p_today date) returns table (deck_id bigint, n bigint)
language sql stable security invoker set search_path = '' as $$
  with day as (select (p_today + make_interval(hours => rollover_hour)) at time zone timezone as start from flashcards.settings)
  select c.deck_id, count(*) from flashcards.cards c
  where c.id in (select r.card_id from flashcards.reviews r where r.reviewed_at >= (select start from day) and r.rating > 0)
    and not exists (select 1 from flashcards.reviews r
      where r.card_id = c.id and r.reviewed_at < (select start from day) and r.rating > 0)
  group by c.deck_id;
$$;

-- How many reviews were done today in each deck.
create or replace function flashcards.studied_today(p_today date) returns table (deck_id bigint, n bigint)
language sql stable security invoker set search_path = '' as $$
  select c.deck_id, count(*) from flashcards.reviews r join flashcards.cards c on c.id = r.card_id
  where r.rating > 0 and r.reviewed_at >= (select (p_today + make_interval(hours => rollover_hour)) at time zone timezone from flashcards.settings)
  group by c.deck_id;
$$;

-- How many cards due for review were answered today. Learning cards don't count.
create or replace function flashcards.reviewed_today(p_today date) returns table (deck_id bigint, n bigint)
language sql stable security invoker set search_path = '' as $$
  select c.deck_id, count(*) from flashcards.reviews r join flashcards.cards c on c.id = r.card_id
  where r.rating > 0 and r.kind = 1
    and r.reviewed_at >= (select (p_today + make_interval(hours => rollover_hour)) at time zone timezone from flashcards.settings)
  group by c.deck_id;
$$;

-- Counts for each deck on its own. The app adds up subdecks and applies the limits.
drop function if exists flashcards.deck_counts(date, timestamptz);
create function flashcards.deck_counts(p_today date, p_now timestamptz default now())
returns table (deck_id bigint, name text, new_count bigint, learning_count bigint, due_count bigint, total bigint,
  new_limit integer, new_today bigint, archived boolean, add_style text,
  goal integer, studied_today bigint, review_limit integer, reviewed_today bigint)
language sql stable security invoker set search_path = '' as $$
  select d.id, d.name,
    count(c.id) filter (where c.state = 'new' and not c.suspended),
    count(c.id) filter (where c.state in ('learning', 'relearning') and not c.suspended
      and (c.due_at <= p_now or c.due_on <= p_today)),
    count(c.id) filter (where c.state = 'review' and not c.suspended and c.due_on <= p_today),
    count(c.id), d.new_per_day, coalesce(max(t.n), 0), d.archived, d.add_style,
    d.daily_goal, coalesce(max(s.n), 0), d.review_limit, coalesce(max(v.n), 0)
  from flashcards.decks d left join flashcards.cards c on c.deck_id = d.id
    left join flashcards.new_today(p_today) t on t.deck_id = d.id
    left join flashcards.studied_today(p_today) s on s.deck_id = d.id
    left join flashcards.reviewed_today(p_today) v on v.deck_id = d.id
  group by d.id order by d.name;
$$;

create or replace function flashcards.set_new_limit(p_deck bigint, p_limit integer) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if p_limit < 0 then raise exception 'The limit can''t be below 0'; end if;
  update flashcards.decks set new_per_day = coalesce(p_limit, 9999) where id = p_deck;
  if not found then raise exception 'deck not found'; end if;
end $$;

-- No number means no limit.
create or replace function flashcards.set_review_limit(p_deck bigint, p_limit integer) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if p_limit < 0 then raise exception 'The limit can''t be below 0'; end if;
  update flashcards.decks set review_limit = p_limit where id = p_deck;
  if not found then raise exception 'deck not found'; end if;
end $$;

create or replace function flashcards.set_archived(p_deck bigint, p_archived boolean) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  update flashcards.decks set archived = p_archived where id = p_deck;
  if not found then raise exception 'deck not found'; end if;
end $$;

-- Without a deck, the goal is for all decks together.
create or replace function flashcards.set_goal(p_deck bigint, p_goal integer) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  if p_deck is null then update flashcards.settings set daily_goal = p_goal where user_id = auth.uid();
  else update flashcards.decks set daily_goal = p_goal where id = p_deck; end if;
  if not found then raise exception 'deck not found'; end if;
end $$;

-- Renames a deck, moves it inside another (or to the top, without a parent), or both.
-- Its subdecks follow. Cards, history and limits stay as they are.
create or replace function flashcards.place_deck(p_deck bigint, p_parent bigint, p_label text) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  old text := (select name from flashcards.decks where id = p_deck);
  above text := (select name from flashcards.decks where id = p_parent);
  label text := trim(p_label);
  new text;
begin
  if old is null or (p_parent is not null and above is null) then raise exception 'deck not found'; end if;
  if coalesce(label, '') = '' or label like '%::%' or label like ':%' or label like '%:' then
    raise exception 'That name can''t be used for a deck';
  end if;
  if above = old or starts_with(above, old || '::') then raise exception 'A deck can''t go inside itself'; end if;
  new := coalesce(above || '::', '') || label;
  if new = old then return; end if;
  update flashcards.decks set name = new || substr(name, length(old) + 1)
  where name = old or starts_with(name, old || '::');
exception when unique_violation then
  raise exception 'You already have a deck with that name there';
end $$;

-- Decks from Anki that were deleted here, so that another import leaves them out.
create table if not exists flashcards.deleted_decks (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  anki_id bigint not null,
  primary key (user_id, anki_id)
);
alter table flashcards.deleted_decks enable row level security;
drop policy if exists owner_only on flashcards.deleted_decks;
create policy owner_only on flashcards.deleted_decks for all to authenticated
  using (user_id = (select auth.uid()) and exists (select 1 from flashcards.settings))
  with check (user_id = (select auth.uid()) and exists (select 1 from flashcards.settings));
revoke all on flashcards.deleted_decks from anon, authenticated;
grant select, insert, delete on flashcards.deleted_decks to authenticated;

-- Permanently deletes a deck, its subdecks and their cards. The answers given stay in the
-- history, without their card. p_cards is the number the person was shown and agreed to.
create or replace function flashcards.delete_deck(p_deck bigint, p_cards bigint) returns void
language plpgsql security invoker set search_path = '' set statement_timeout = '60s' as $$
declare
  root text := (select name from flashcards.decks where id = p_deck);
  gone bigint[] := array(select id from flashcards.decks where name = root or starts_with(name, root || '::'));
  gone_cards bigint[] := array(select id from flashcards.cards where deck_id = any(gone));
  touched bigint[] := array(select distinct note_id from flashcards.cards where deck_id = any(gone));
begin
  if root is null then raise exception 'deck not found'; end if;
  if cardinality(gone_cards) is distinct from p_cards::int then
    raise exception 'This deck has changed since the page loaded. Reload and check again';
  end if;
  insert into flashcards.deleted_decks (anki_id)
  select anki_id from flashcards.decks where id = any(gone) and anki_id is not null on conflict do nothing;
  update flashcards.reviews set card_id = null where card_id = any(gone_cards);
  delete from flashcards.cards where id = any(gone_cards);
  -- A note can have cards in several decks; it goes when its last card does.
  delete from flashcards.notes n where n.id = any(touched)
    and not exists (select 1 from flashcards.cards c where c.note_id = n.id);
  delete from flashcards.decks where id = any(gone);
end $$;

-- Applies limits to a list of cards in order: the deepest deck first, keeping the cards that
-- come first. `room` is what each limited deck has left today, by name.
create or replace function flashcards.keep_within(ids bigint[], names text[], room jsonb) returns bigint[]
language plpgsql immutable security invoker set search_path = '' as $$
declare d record;
begin
  for d in select key as name, value::bigint as cap from jsonb_each_text(room)
    order by array_length(string_to_array(key, '::'), 1) desc
  loop
    select coalesce(array_agg(id order by o), '{}'), coalesce(array_agg(name order by o), '{}') into ids, names
    from (select u.*, row_number() over (partition by (u.name = d.name or starts_with(u.name, d.name || '::')) order by u.o) as n
      from unnest(ids, names) with ordinality u(id, name, o)) v
    where n <= d.cap or not (name = d.name or starts_with(name, d.name || '::'));
  end loop;
  return ids;
end $$;

-- As in review.sql, but new cards and reviews stop at the limits of their deck and every deck
-- above it, and archived subdecks are left out. The longest overdue reviews come first. Cards
-- still being learned are never held back.
create or replace function flashcards.study_queue(p_deck bigint, p_today date, p_limit integer default 500) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  root text := (select name from flashcards.decks where id = p_deck);
  hidden text[] := array(select name from flashcards.decks where archived);
  ids bigint[]; names text[];
  old_ids bigint[]; old_names text[];
  room jsonb; old_room jsonb;
begin
  -- What's left today in each limited deck that contains the chosen deck or sits inside it.
  with near as (
    select x.name, x.new_per_day, x.review_limit from flashcards.decks x
    where x.name = root or starts_with(x.name, root || '::') or starts_with(root, x.name || '::')),
  fresh as (select s.name, t.n from flashcards.new_today(p_today) t join flashcards.decks s on s.id = t.deck_id),
  seen as (select s.name, t.n from flashcards.reviewed_today(p_today) t join flashcards.decks s on s.id = t.deck_id)
  select
    (select coalesce(jsonb_object_agg(x.name, greatest(0, x.new_per_day - (select coalesce(sum(f.n), 0) from fresh f
      where f.name = x.name or starts_with(f.name, x.name || '::')))), '{}') from near x where x.new_per_day < 9999),
    (select coalesce(jsonb_object_agg(x.name, greatest(0, x.review_limit - (select coalesce(sum(f.n), 0) from seen f
      where f.name = x.name or starts_with(f.name, x.name || '::')))), '{}') from near x where x.review_limit is not null)
  into room, old_room;

  -- First cut: no deck can give more than the tightest limit above it. This keeps the next step quick.
  with decks as (
    select k.id, k.name, (select min(l.value::bigint) from jsonb_each_text(room) l
      where k.name = l.key or starts_with(k.name, l.key || '::')) as cap
    from flashcards.decks k where (k.name = root or starts_with(k.name, root || '::'))
      and not exists (select 1 from unnest(hidden) h where k.name = h or starts_with(k.name, h || '::'))),
  new as (
    select c.id, k.name, k.cap, row_number() over w as n, row_number() over (partition by k.id order by c.template_ord, c.new_position, c.id) as own
    from flashcards.cards c join decks k on k.id = c.deck_id
    where c.state = 'new' and not c.suspended
    window w as (order by c.template_ord, k.name collate "C", c.new_position, c.id))
  select coalesce(array_agg(id order by n), '{}'), coalesce(array_agg(name order by n), '{}') into ids, names
  from new where cap is null or own <= cap;
  ids := flashcards.keep_within(ids, names, room);

  select coalesce(array_agg(c.id order by c.due_on, md5(c.id::text || p_today)), '{}'),
    coalesce(array_agg(k.name order by c.due_on, md5(c.id::text || p_today)), '{}') into old_ids, old_names
  from flashcards.cards c join flashcards.decks k on k.id = c.deck_id
  where c.state = 'review' and c.due_on <= p_today and not c.suspended and (k.name = root or starts_with(k.name, root || '::'))
    and not exists (select 1 from unnest(hidden) h where k.name = h or starts_with(k.name, h || '::'));
  old_ids := flashcards.keep_within(old_ids, old_names, old_room);

  return (
    with c as (
      select c.id, c.due_at, c.due_on
      from flashcards.cards c join flashcards.decks k on k.id = c.deck_id
      where c.state in ('learning', 'relearning') and not c.suspended and (k.name = root or starts_with(k.name, root || '::'))
        and not exists (select 1 from unnest(hidden) h where k.name = h or starts_with(k.name, h || '::'))),
    due as (
      select id, due_on from c where due_on <= p_today
      union all select id, due_on from flashcards.cards where id = any(old_ids)),
    main as (
      select u.id, 'new' as kind, u.n, count(*) over () as total from unnest(ids) with ordinality u(id, n)
      union all
      select id, 'due', row_number() over (order by due_on, md5(id::text || p_today)), count(*) over () from due),
    front as (
      select id, kind, n::float8 / (total + 1) as place from main order by place, kind limit p_limit)
    select jsonb_build_object(
      'main', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'kind', kind) order by place, kind), '[]') from front),
      'learning', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'due_at', due_at) order by due_at, id), '[]')
        from c where due_at is not null),
      'new_total', (select count(*) from main where kind = 'new'),
      'due_total', (select count(*) from main where kind = 'due')));
end $$;

-- Which AI writes the cards. The key can be saved but not read back by the page: only
-- the "flashcards-ai" server function can see it.
create table if not exists flashcards.ai_settings (
  user_id uuid primary key default auth.uid() references auth.users on delete cascade,
  provider text not null check (provider in ('anthropic', 'openai', 'gemini', 'openrouter', 'custom')),
  base_url text check (base_url ~ '^https://[^[:space:]]+$'),
  model text,
  api_key text,
  key_hint text generated always as (case when length(api_key) >= 20 then right(api_key, 4) end) stored,
  has_key boolean generated always as (api_key is not null) stored,
  check ((provider = 'custom') = (base_url is not null))
);
alter table flashcards.ai_settings enable row level security;
drop policy if exists owner_only on flashcards.ai_settings;
-- Only the owner's login can see a row in settings, so this keeps everyone else out.
create policy owner_only on flashcards.ai_settings for all to authenticated
  using (user_id = (select auth.uid()) and exists (select 1 from flashcards.settings))
  with check (user_id = (select auth.uid()) and exists (select 1 from flashcards.settings));
revoke all on flashcards.ai_settings from anon, authenticated;
grant insert, update, delete, select (user_id, provider, base_url, model, key_hint, has_key) on flashcards.ai_settings to authenticated;
grant usage on schema flashcards to service_role;
grant select on flashcards.ai_settings to service_role;

-- Leaving out the key keeps the saved one, but never carries it over to another service.
create or replace function flashcards.save_ai(p_provider text, p_base_url text, p_model text, p_key text default null) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  delete from flashcards.ai_settings where user_id = auth.uid()
    and (provider, base_url) is distinct from (p_provider, p_base_url);
  update flashcards.ai_settings set model = nullif(p_model, '') where user_id = auth.uid();
  if not found then
    insert into flashcards.ai_settings (provider, base_url, model) values (p_provider, p_base_url, nullif(p_model, ''));
  end if;
  if p_key <> '' then update flashcards.ai_settings set api_key = p_key where user_id = auth.uid(); end if;
end $$;

create or replace function flashcards.create_deck(p_name text) returns bigint
language plpgsql security invoker set search_path = '' as $$
declare new_id bigint;
begin
  if trim(p_name) = '' then raise exception 'The deck needs a name'; end if;
  insert into flashcards.decks (name, new_per_day) values (trim(p_name), 9999) on conflict (user_id, name) do nothing;
  select id into new_id from flashcards.decks where name = trim(p_name);
  return new_id;
end $$;

-- Saves a quickly added card and returns it. Repeating a request returns the same card.
-- It goes ahead of the deck's other new cards, so it comes up next.
create or replace function flashcards.add_note(p_request uuid, p_deck bigint, p_style text, p_fields jsonb) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare
  v_note bigint := (select id from flashcards.notes where request_id = p_request);
  v_type bigint;
  v_name text;
  v_fields text[];
  v_design jsonb;
  v_mine text := '{{#Note}}<div class="mine">{{Note}}</div>{{/Note}}';
begin
  if v_note is null then
    case p_style
    when 'english' then
      v_name := 'English word'; v_fields := '{Word,Part of Speech,Definition,Example,Note}';
      v_design := jsonb_build_object('name', 'Word', 'front', '<p class="word">{{Word}}</p>', 'back', '{{FrontSide}}<hr>'
        '<p><span class="pos">{{Part of Speech}}</span></p><p>{{Definition}}</p><p class="example">{{Example}}</p>' || v_mine);
    when 'turkish' then
      v_name := 'Turkish word'; v_fields := '{Turkish,Part of Speech,English,Example,Example Translation,Note}';
      v_design := jsonb_build_object('name', 'Turkish to English', 'front', '<p class="word">{{Turkish}}</p>', 'back', '{{FrontSide}}<hr>'
        '<p><span class="pos">{{Part of Speech}}</span> <span class="meaning">{{English}}</span></p>'
        '<p class="example">{{Example}}</p><p class="ask">{{Example Translation}}</p>' || v_mine);
    when 'idea' then
      v_name := 'Idea'; v_fields := '{Idea,Description,Note}';
      v_design := jsonb_build_object('name', 'Idea', 'front', '<p class="word">{{Idea}}</p>', 'back', '{{FrontSide}}<hr><p>{{Description}}</p>' || v_mine);
    else raise exception 'unknown card type';
    end case;
    if not (p_fields ?& v_fields) then raise exception 'some of the card is missing'; end if;

    update flashcards.decks set add_style = p_style where id = p_deck and not archived;
    if not found then raise exception 'deck not found'; end if;
    select id into v_type from flashcards.note_types where name = v_name and anki_id is null;
    if v_type is null then
      insert into flashcards.note_types (name, field_names, templates) values (v_name, v_fields, jsonb_build_array(v_design)) returning id into v_type;
    else
      update flashcards.note_types set templates = jsonb_build_array(v_design) where id = v_type and templates <> jsonb_build_array(v_design);
    end if;
    insert into flashcards.notes (note_type_id, fields, request_id) values (v_type, p_fields, p_request) returning id into v_note;
    insert into flashcards.cards (note_id, deck_id, new_position)
    select v_note, p_deck, coalesce(min(new_position), 1) - 1 from flashcards.cards where deck_id = p_deck and state = 'new';
  end if;
  return flashcards.review_cards(array(select id from flashcards.cards where note_id = v_note)) -> 0;
end $$;

-- Takes back a card added in the app. Cards from Anki can't be deleted this way.
create or replace function flashcards.remove_note(p_note bigint) returns void
language sql security invoker set search_path = '' as $$
  delete from flashcards.notes where id = p_note and source = 'app';
$$;

-- Everything the stats page shows, for one deck and its subdecks or for all of them.
-- p_days is how far back to look for weak cards. Past study includes cards since archived
-- or deleted; what's ahead doesn't.
create or replace function flashcards.stats(p_today date, p_days integer, p_deck bigint default null) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  cfg flashcards.settings;
  root text := (select name from flashcards.decks where id = p_deck);
  hidden text[] := array(select name from flashcards.decks where archived);
  inside bigint[];
  active bigint[];
begin
  select * into cfg from flashcards.settings;
  if cfg.user_id is null then raise exception 'Import your cards first'; end if;
  if p_deck is not null and root is null then raise exception 'deck not found'; end if;
  inside := array(select id from flashcards.decks where root is null or name = root or starts_with(name, root || '::'));
  active := array(select d.id from flashcards.decks d where d.id = any(inside)
    and not exists (select 1 from unnest(hidden) h where d.name = h or starts_with(d.name, h || '::')));
  return (
    with log as materialized (
      select r.card_id, c.deck_id, c.suspended, r.rating, r.kind, r.last_interval, r.duration_ms,
        ((r.reviewed_at at time zone cfg.timezone) - make_interval(hours => cfg.rollover_hour))::date as day
      from flashcards.reviews r left join flashcards.cards c on c.id = r.card_id
      where r.rating > 0 and (p_deck is null or c.deck_id = any(inside))),
    firsts as (select day, count(*) as n from (select min(day) as day from log where card_id is not null group by card_id) f group by day),
    days as (
      select l.day, count(*) as reviews, round(sum(l.duration_ms) / 1000.0) as seconds,
        count(*) filter (where kind = 1 and last_interval < 21) as young, count(*) filter (where kind = 1 and last_interval < 21 and rating > 1) as young_ok,
        count(*) filter (where kind = 1 and last_interval >= 21) as mature, count(*) filter (where kind = 1 and last_interval >= 21 and rating > 1) as mature_ok
      from log l group by l.day),
    weak as (
      select card_id, count(distinct day) filter (where rating = 1) as missed, count(distinct day) as studied
      from log where day > p_today - p_days and deck_id = any(active) and not suspended
      group by card_id having count(distinct day) filter (where rating = 1) >= 2
      order by missed desc, studied, card_id limit 15),
    mine as (select * from flashcards.cards where deck_id = any(active))
    select jsonb_build_object(
      'goal', case when p_deck is null then cfg.daily_goal else (select daily_goal from flashcards.decks where id = p_deck) end,
      'retention', cfg.desired_retention, 'params', cfg.fsrs_params, 'max_interval', cfg.max_interval_days,
      'days', (select coalesce(jsonb_agg(to_jsonb(d) || jsonb_build_object('new', coalesce(f.n, 0)) order by d.day), '[]')
        from days d left join firsts f on f.day = d.day),
      'weak', (select coalesce(jsonb_agg(to_jsonb(w) order by missed desc, studied, card_id), '[]') from weak w),
      'cards', (select jsonb_build_object('new', count(*) filter (where state = 'new' and not suspended),
          'learning', count(*) filter (where state in ('learning', 'relearning') and not suspended),
          'young', count(*) filter (where state = 'review' and interval_days < 21 and not suspended),
          'mature', count(*) filter (where state = 'review' and interval_days >= 21 and not suspended),
          'suspended', count(*) filter (where suspended)) from mine),
      -- For the forecast: days until due, stability, difficulty, days since last answered.
      'ahead', (select coalesce(jsonb_agg(jsonb_build_array(greatest(coalesce(due_on - p_today, 0), 0), stability, difficulty,
          greatest(p_today - ((last_review_at at time zone cfg.timezone) - make_interval(hours => cfg.rollover_hour))::date, 0)) order by id), '[]')
        from mine where state <> 'new' and not suspended)));
end $$;

-- Browse: finding and looking at notes. A "word" here is one note with all its cards.

-- A field as plain text: no formatting or sound names, and spaces tidied up.
create or replace function flashcards.plain(t text) returns text
language sql immutable security invoker set search_path = '' as $$
  select btrim(regexp_replace(replace(replace(replace(replace(replace(replace(
    regexp_replace(regexp_replace(coalesce(t, ''), '<(br|/?div|/?p|/?li|/?tr|/?td|hr)\M[^>]*>|\[sound:[^]]*\]', ' ', 'gi'), '<[^>]*>', '', 'g'),
    '&nbsp;', ' '), '&lt;', '<'), '&gt;', '>'), '&quot;', '"'), '&#39;', ''''), '&amp;', '&'), '\s+', ' ', 'g'));
$$;

-- For comparing: small letters, with plain ones for the Turkish, so "sis" also finds "şiş".
create or replace function flashcards.fold(t text) returns text
language sql immutable security invoker set search_path = '' as $$
  select lower(translate(normalize(t, nfc), 'İIıŞşÇçĞğÖöÜüÂâÎîÛû', 'iiissccggoouuaaiiuu'));
$$;

-- What a word is called: its Turkish side if it has one, otherwise its first field.
create or replace function flashcards.front_of(p_fields jsonb, p_names text[]) returns text
language sql immutable security invoker set search_path = '' as $$
  select coalesce(nullif(flashcards.plain(p_fields ->> 'Turkish Word'), ''), flashcards.plain(p_fields ->> p_names[1]));
$$;

-- For spotting duplicates: ignores capitals and formatting but, unlike fold, not Turkish letters,
-- since "ılık" and "ilik" are different words. A capital I is ı in Turkish and i elsewhere;
-- a word with ı, ş or ğ in it is taken as Turkish whatever its card type.
create or replace function flashcards.same_word(t text, p_turkish boolean) returns text
language sql immutable security invoker set search_path = '' as $$
  select lower(translate(normalize(flashcards.plain(t), nfc), 'İI', case when p_turkish or t ~ '[ıİşŞğĞ]' then 'iı' else 'ii' end));
$$;
create or replace function flashcards.word_key(p_fields jsonb, p_names text[]) returns text
language sql immutable security invoker set search_path = '' as $$
  select flashcards.same_word(flashcards.front_of(p_fields, p_names), p_fields ? 'Turkish Word' or p_names[1] ilike 'turkish%');
$$;

-- The cards a change would reach: those of the chosen words, and inside a deck only the ones there.
create or replace function flashcards.chosen_cards(p_notes bigint[], p_deck bigint) returns setof flashcards.cards
language sql stable security invoker set search_path = '' as $$
  select c.* from flashcards.cards c join flashcards.decks d on d.id = c.deck_id
  where c.note_id = any(p_notes) and (p_deck is null or exists (
    select 1 from flashcards.decks r where r.id = p_deck and (d.name = r.name or starts_with(d.name, r.name || '::'))));
$$;

-- Words already in a deck or its subdecks with the same front as p_word, for the new-card
-- warning. With p_note, checks that saved card instead, against the words added before it.
create or replace function flashcards.find_duplicates(p_deck bigint, p_word text, p_style text, p_note bigint default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with wanted as (select case when p_note is null then flashcards.same_word(p_word, p_style = 'turkish')
    else (select flashcards.word_key(n.fields, t.field_names) from flashcards.notes n join flashcards.note_types t on t.id = n.note_type_id where n.id = p_note) end as key)
  select coalesce(jsonb_agg(jsonb_build_object('note_id', n.id, 'front', left(flashcards.front_of(n.fields, t.field_names), 160)) order by n.id), '[]')
  from flashcards.notes n join flashcards.note_types t on t.id = n.note_type_id, wanted
  where (p_note is null or n.id < p_note) and wanted.key <> '' and flashcards.word_key(n.fields, t.field_names) = wanted.key
    and exists (select 1 from flashcards.chosen_cards(array[n.id], p_deck));
$$;

-- One page of words. p_deck includes subdecks. p_tag '' means words without tags. Deck and
-- state are about cards: a word is listed if at least one of its cards fits both, and what's
-- said about it (decks, due date, misses) counts only the cards that fit. No p_sort means
-- best match first when searching, otherwise newest. p_state 'duplicates' means words with the same
-- front as another one in p_deck, or anywhere without a p_deck, listed side by side. p_ids adds the id of every match, for Select all.
create or replace function flashcards.browse(p_today date, p_search text default '', p_deck bigint default null, p_tag text default null,
  p_state text default null, p_sort text default null, p_limit integer default 100, p_offset integer default 0, p_ids boolean default false) returns jsonb
language plpgsql stable security invoker set search_path = '' as $$
declare
  cfg flashcards.settings;
  root text := (select name from flashcards.decks where id = p_deck);
  inside bigint[];
  weak bigint[];
  twins bigint[];
  term text := flashcards.fold(btrim(regexp_replace(coalesce(p_search, ''), '\s+', ' ', 'g')));
  words text[] := array(select w from unnest(string_to_array(term, ' ')) w where w <> '');
begin
  if p_deck is not null and root is null then raise exception 'deck not found'; end if;
  select * into cfg from flashcards.settings;
  inside := array(select id from flashcards.decks where name = root or starts_with(name, root || '::'));
  if p_state = 'weak' then -- as on the stats page: missed on two or more of the last 30 days
    weak := array(select card_id from (
      select r.card_id, ((r.reviewed_at at time zone cfg.timezone) - make_interval(hours => cfg.rollover_hour))::date as day
      from flashcards.reviews r where r.rating = 1 and r.card_id is not null and r.reviewed_at > p_today - 32) m
      where day > p_today - 30 group by card_id having count(distinct day) >= 2);
  end if;
  if p_state = 'duplicates' then
    twins := array(select id from (
      select k.id, count(*) over (partition by k.key) as n from (
        select n.id, flashcards.word_key(n.fields, t.field_names) as key from flashcards.notes n join flashcards.note_types t on t.id = n.note_type_id
        where exists (select 1 from flashcards.cards c where c.note_id = n.id and (p_deck is null or c.deck_id = any(inside)))) k
      where k.key <> '') x where x.n > 1);
  end if;
  return (
    with fits as materialized (
      select c.note_id, count(*) as cards, array_agg(distinct c.deck_id) as decks, coalesce(sum(a.n), 0) as missed,
        count(*) filter (where c.suspended) as suspended,
        count(*) filter (where c.state = 'new' and not c.suspended) as new,
        count(*) filter (where c.state in ('learning', 'relearning') and not c.suspended) as learning,
        min(coalesce(c.due_on, ((c.due_at at time zone cfg.timezone) - make_interval(hours => cfg.rollover_hour))::date))
          filter (where c.state <> 'new' and not c.suspended) as due
      from flashcards.cards c left join (select r.card_id, count(*) as n from flashcards.reviews r where r.rating = 1 group by r.card_id) a on a.card_id = c.id
      where (p_deck is null or c.deck_id = any(inside)) and case coalesce(p_state, '')
        when '' then true
        when 'new' then c.state = 'new' and not c.suspended
        when 'learning' then c.state in ('learning', 'relearning') and not c.suspended
        when 'due' then c.state = 'review' and c.due_on <= p_today and not c.suspended
        when 'weak' then c.id = any(weak) and not c.suspended
        when 'suspended' then c.suspended
        when 'duplicates' then c.note_id = any(twins)
        else false end
      group by c.note_id),
    found as materialized (
      select f.*, n.tags, n.created_at, x.front, x.meaning, flashcards.fold(x.front) as sort_front, flashcards.fold(x.meaning) as sort_meaning,
        case when p_state = 'duplicates' then flashcards.word_key(n.fields, t.field_names) end as twin
      from fits f join flashcards.notes n on n.id = f.note_id join flashcards.note_types t on t.id = n.note_type_id
      cross join lateral (select
        flashcards.front_of(n.fields, t.field_names) as front,
        flashcards.plain(coalesce(nullif(n.fields ->> 'Meaning', ''), nullif(n.fields ->> 'English', ''), nullif(n.fields ->> 'Definition', ''),
          nullif(n.fields ->> 'Description', ''), n.fields ->> t.field_names[2])) as meaning) x
      where (p_tag is null or case when p_tag = '' then n.tags = '{}' else p_tag = any(n.tags) end)
        and (words = '{}' or (select bool_and(strpos(b.body, w) > 0) from unnest(words) w,
          (select flashcards.fold(flashcards.plain(string_agg(v.value, ' '))) as body from jsonb_each_text(n.fields) v offset 0) b))),
    ranked as (
      select *, row_number() over (order by
        case when p_sort is null and term <> '' then case
          when sort_front = term then 0 when sort_meaning = term then 1 when starts_with(sort_front, term) then 2
          when strpos(sort_front, term) > 0 then 3 when strpos(sort_meaning, term) > 0 then 4 else 5 end end,
        case when p_sort is null then twin end collate "C",
        case when p_sort = 'name' then sort_front collate "C" end,
        case when p_sort = 'due' then due end,
        case when p_sort = 'missed' then missed end desc nulls last,
        created_at desc, note_id desc) as n
      from found)
    select jsonb_build_object('total', (select count(*) from found), 'cards', (select coalesce(sum(cards), 0) from found),
      'rows', (select coalesce(jsonb_agg(jsonb_build_object('note_id', note_id, 'front', left(front, 160), 'meaning', left(meaning, 160), 'tags', tags,
        'cards', cards, 'decks', decks, 'missed', missed, 'suspended', suspended, 'new', new, 'learning', learning, 'due', due) order by n), '[]')
        from ranked where n > p_offset and n <= p_offset + p_limit))
      || case when p_ids then jsonb_build_object('ids', (select coalesce(jsonb_agg(note_id), '[]') from found)) else '{}' end);
end $$;

-- One word: its cards, ready to show, and what was answered when.
create or replace function flashcards.word(p_note bigint) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('note_id', n.id, 'tags', n.tags, 'created_at', n.created_at,
    'cards', flashcards.review_cards(array(select id from flashcards.cards where note_id = n.id)),
    'reviews', (select coalesce(jsonb_agg(jsonb_build_object('card_id', r.card_id, 'at', r.reviewed_at, 'rating', r.rating,
        'interval', r.interval, 'seconds', round(r.duration_ms / 1000.0)) order by r.reviewed_at desc, r.id desc), '[]')
      from flashcards.reviews r join flashcards.cards c on c.id = r.card_id where c.note_id = n.id))
  from flashcards.notes n where n.id = p_note;
$$;

create or replace function flashcards.tag_list() returns table (tag text, words bigint)
language sql stable security invoker set search_path = '' as $$
  select t, count(*) from flashcards.notes n, unnest(n.tags) t group by t order by t;
$$;

-- As in Anki, a tag is one word. Repeats and blanks are dropped.
create or replace function flashcards.set_tags(p_note bigint, p_tags text[]) returns text[]
language plpgsql security invoker set search_path = '' as $$
declare kept text[];
begin
  if exists (select 1 from unnest(p_tags) t where btrim(t) ~ '\s') then raise exception 'A tag can''t contain a space'; end if;
  kept := array(select t from (select btrim(t) as t, min(o) as o from unnest(p_tags) with ordinality u(t, o) where btrim(t) <> '' group by 1) x order by o);
  update flashcards.notes set tags = kept where id = p_note;
  if not found then raise exception 'word not found'; end if;
  return kept;
end $$;

-- Changing many words at once. Only the latest change can be undone, so only that is kept:
-- each row as it was, and as the change left it.
create table if not exists flashcards.last_change (
  user_id uuid not null default auth.uid() references auth.users on delete cascade,
  request_id uuid not null,
  kind text not null check (kind in ('card', 'note')),
  row_id bigint not null,
  before jsonb not null,
  after jsonb not null,
  primary key (user_id, kind, row_id)
);
alter table flashcards.last_change enable row level security;
drop policy if exists owner_only on flashcards.last_change;
create policy owner_only on flashcards.last_change for all to authenticated
  using (user_id = (select auth.uid()) and exists (select 1 from flashcards.settings))
  with check (user_id = (select auth.uid()) and exists (select 1 from flashcards.settings));
revoke all on flashcards.last_change from anon, authenticated;
grant select, insert, delete on flashcards.last_change to authenticated;

-- What to say before changing anything.
create or replace function flashcards.count_chosen(p_notes bigint[], p_deck bigint default null) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select jsonb_build_object('words', (select count(*) from flashcards.notes where id = any(p_notes)),
    'everywhere', (select count(*) from flashcards.cards where note_id = any(p_notes)),
    'cards', count(*), 'suspended', count(*) filter (where suspended), 'studied', count(*) filter (where state <> 'new'))
  from flashcards.chosen_cards(p_notes, p_deck);
$$;

-- The part of a card that a change can touch.
create or replace function flashcards.card_part(c flashcards.cards) returns jsonb
language sql stable security invoker set search_path = '' as $$
  select to_jsonb(c) - '{id,user_id,note_id,template_ord,anki_id,new_position}'::text[];
$$;

-- p_action: move (p_value is a deck's id), suspend, unsuspend, reset, due (a date), tag or
-- untag (tags with spaces between). Returns how many cards, or words for tags, really changed.
-- Tags belong to the word, so they ignore p_deck. New cards have no due date and are left out.
create or replace function flashcards.change_words(p_request uuid, p_action text, p_notes bigint[], p_deck bigint default null, p_value text default null)
returns bigint language plpgsql security invoker set search_path = '' set statement_timeout = '60s' as $$
declare
  target bigint;
  day date;
  given text[];
  n bigint := (select count(*) from flashcards.last_change where request_id = p_request);
begin
  if n > 0 then return n; end if; -- the same request again, after its answer got lost
  if p_action = 'move' then
    select id into target from flashcards.decks where id = p_value::bigint;
    if target is null then raise exception 'deck not found'; end if;
  elsif p_action = 'due' then day := p_value::date;
    if day is null then raise exception 'Choose a date'; end if;
  elsif p_action in ('tag', 'untag') then
    given := array(select t from (select t, min(o) as o from regexp_split_to_table(coalesce(p_value, ''), '[\s,]+') with ordinality u(t, o) where t <> '' group by t) x order by o);
    if given = '{}' then raise exception 'Type a tag'; end if;
  elsif p_action not in ('suspend', 'unsuspend', 'reset') then raise exception 'unknown action';
  end if;
  delete from flashcards.last_change where user_id = auth.uid();

  if given is not null then
    with old as (
      select id, tags, case p_action when 'tag' then tags || array(select t from unnest(given) with ordinality u(t, o) where t <> all(tags) order by o)
        else array(select t from unnest(tags) with ordinality u(t, o) where t <> all(given) order by o) end as new
      from flashcards.notes where id = any(p_notes) for update),
    done as (update flashcards.notes x set tags = old.new from old where x.id = old.id and x.tags <> old.new returning x.id, old.tags as was, x.tags)
    insert into flashcards.last_change (request_id, kind, row_id, before, after)
    select p_request, 'note', id, to_jsonb(was), to_jsonb(tags) from done;
  else
    with old as (
      select c.id, flashcards.card_part(c) as part from flashcards.cards c
      where c.id = any(array(select id from flashcards.chosen_cards(p_notes, p_deck))) and case p_action
        when 'move' then c.deck_id <> target when 'suspend' then not c.suspended when 'unsuspend' then c.suspended
        when 'reset' then c.state <> 'new' else c.state <> 'new' and (c.due_at is not null or c.due_on is distinct from day) end
      for update),
    done as (
      update flashcards.cards c set
        deck_id = case when p_action = 'move' then target else c.deck_id end,
        suspended = case p_action when 'suspend' then true when 'unsuspend' then false else c.suspended end,
        due_on = case p_action when 'due' then day when 'reset' then null else c.due_on end,
        due_at = case when p_action in ('due', 'reset') then null else c.due_at end,
        state = case when p_action = 'reset' then 'new' else c.state end,
        interval_days = case when p_action = 'reset' then 0 else c.interval_days end,
        steps_left = case when p_action = 'reset' then 0 else c.steps_left end,
        stability = case when p_action = 'reset' then null else c.stability end,
        difficulty = case when p_action = 'reset' then null else c.difficulty end,
        last_review_at = case when p_action = 'reset' then null else c.last_review_at end,
        reps = case when p_action = 'reset' then 0 else c.reps end,
        lapses = case when p_action = 'reset' then 0 else c.lapses end
      from old where c.id = old.id returning c.id, old.part, flashcards.card_part(c) as new)
    insert into flashcards.last_change (request_id, kind, row_id, before, after)
    select p_request, 'card', id, part, new from done;
  end if;
  get diagnostics n = row_count;
  return n;
end $$;

-- Renames a tag on every word that has it. Renaming to a tag that's already in use merges the
-- two, and no p_to removes the tag. Returns how many words changed; undo_change puts them back.
create or replace function flashcards.change_tag(p_request uuid, p_from text, p_to text default null) returns bigint
language plpgsql security invoker set search_path = '' set statement_timeout = '60s' as $$
declare
  name text := btrim(p_to);
  n bigint := (select count(*) from flashcards.last_change where request_id = p_request);
begin
  if n > 0 then return n; end if; -- the same request again, after its answer got lost
  if name = '' then raise exception 'Type a tag'; end if;
  if name ~ '[\s,]' then raise exception 'A tag can''t contain a space or comma'; end if;
  delete from flashcards.last_change where user_id = auth.uid();
  with old as (
    select id, tags, array(select t from (select case when t = p_from then name else t end as t, min(o) as o
      from unnest(tags) with ordinality u(t, o) group by 1) x where t is not null order by o) as new
    from flashcards.notes where p_from = any(tags) for update),
  done as (update flashcards.notes x set tags = old.new from old where x.id = old.id and x.tags <> old.new returning x.id, old.tags as was, x.tags)
  insert into flashcards.last_change (request_id, kind, row_id, before, after)
  select p_request, 'note', id, to_jsonb(was), to_jsonb(tags) from done;
  get diagnostics n = row_count;
  return n;
end $$;

-- Puts back what the latest change did, except where something has changed again since, such as
-- a card that was studied. Returns how many were put back and how many were left alone.
create or replace function flashcards.undo_change(p_request uuid) returns jsonb
language plpgsql security invoker set search_path = '' set statement_timeout = '60s' as $$
declare
  total bigint := (select count(*) from flashcards.last_change where request_id = p_request);
  cards bigint;
  notes bigint;
begin
  if total = 0 then raise exception 'There''s nothing left to undo'; end if;
  update flashcards.cards c set deck_id = b.deck_id, suspended = b.suspended, state = b.state, due_at = b.due_at, due_on = b.due_on,
    interval_days = b.interval_days, steps_left = b.steps_left, stability = b.stability, difficulty = b.difficulty,
    last_review_at = b.last_review_at, reps = b.reps, lapses = b.lapses
  from flashcards.last_change l, jsonb_populate_record(null::flashcards.cards, l.before) b
  where l.request_id = p_request and l.kind = 'card' and c.id = l.row_id and flashcards.card_part(c) = l.after
    and exists (select 1 from flashcards.decks d where d.id = b.deck_id);
  get diagnostics cards = row_count;
  update flashcards.notes n set tags = array(select jsonb_array_elements_text(l.before)) from flashcards.last_change l
  where l.request_id = p_request and l.kind = 'note' and n.id = l.row_id and to_jsonb(n.tags) = l.after;
  get diagnostics notes = row_count;
  delete from flashcards.last_change where request_id = p_request;
  return jsonb_build_object('restored', cards + notes, 'skipped', total - cards - notes);
end $$;

-- Deletes whole words for good, with their cards in every deck. As with delete_deck, past
-- answers stay in the history, and p_cards is the number the person agreed to.
create or replace function flashcards.delete_words(p_notes bigint[], p_cards bigint) returns void
language plpgsql security invoker set search_path = '' set statement_timeout = '60s' as $$
declare gone bigint[] := array(select id from flashcards.cards where note_id = any(p_notes));
begin
  if cardinality(gone) is distinct from p_cards::int then raise exception 'These words have changed since you chose them. Check again'; end if;
  update flashcards.reviews set card_id = null where card_id = any(gone);
  delete from flashcards.notes where id = any(p_notes);
end $$;

revoke execute on all functions in schema flashcards from public;
grant execute on all functions in schema flashcards to authenticated;
notify pgrst, 'reload schema';

commit;

select 'Update finished' as result;
