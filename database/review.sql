-- Adds what the review screen needs. Run once in the SQL Editor, after setup.sql.
-- It only touches the "flashcards" schema, and changes nothing if it fails.

begin;

-- request_id lets a save be repeated safely after a dropped connection.
-- card_before is what Undo puts back.
alter table flashcards.reviews add column request_id uuid, add column card_before jsonb;
create unique index on flashcards.reviews (user_id, request_id);

-- Today's cards for a deck and its subdecks, in Anki's order: new cards by card
-- type, deck and position; reviews oldest due first, shuffled within a day; and
-- the new cards spread evenly among the reviews. Learning cards are listed apart,
-- since they come back at a set time. Daily limits aren't applied yet.
create function flashcards.study_queue(p_deck bigint, p_today date, p_limit integer default 500) returns jsonb
language sql stable security invoker set search_path = '' as $$
  with root as (select name from flashcards.decks where id = p_deck),
  c as (
    select c.id, c.state, c.template_ord, c.new_position, c.due_at, c.due_on, d.name
    from flashcards.cards c join flashcards.decks d on d.id = c.deck_id, root
    where not c.suspended and (d.name = root.name or starts_with(d.name, root.name || '::'))),
  main as (
    select id, 'new' kind, row_number() over (order by template_ord, name collate "C", new_position, id) n,
      count(*) over () total from c where state = 'new'
    union all
    select id, 'due', row_number() over (order by due_on, md5(id::text || p_today)), count(*) over ()
    from c where state <> 'new' and due_on <= p_today),
  front as (
    select id, kind, n::float8 / (total + 1) place from main order by place, kind limit p_limit)
  select jsonb_build_object(
    'main', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'kind', kind) order by place, kind), '[]') from front),
    'learning', (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'due_at', due_at) order by due_at, id), '[]')
      from c where due_at is not null),
    'new_total', (select count(*) from main where kind = 'new'),
    'due_total', (select count(*) from main where kind = 'due'));
$$;

-- Joins run in the order written, starting from the few cards asked for. Just after
-- an import the planner has no statistics and would otherwise scan every note.
create function flashcards.review_cards(p_ids bigint[]) returns jsonb
language sql stable security invoker set search_path = '' set join_collapse_limit = 1 as $$
  select coalesce(jsonb_agg(to_jsonb(c) || jsonb_build_object('fields', n.fields, 'tags', n.tags, 'deck', d.name,
    'note_type', t.name, 'field_names', t.field_names, 'template', t.templates -> c.template_ord::int)), '[]')
  from flashcards.cards c join flashcards.notes n on n.id = c.note_id
    join flashcards.note_types t on t.id = n.note_type_id join flashcards.decks d on d.id = c.deck_id
  where c.id = any(p_ids);
$$;

create function flashcards.suspended_cards() returns jsonb
language sql stable security invoker set search_path = '' as $$
  select flashcards.review_cards(array(select id from flashcards.cards where suspended order by id desc limit 500));
$$;

create function flashcards.media_paths(p_names text[]) returns table (filename text, path text)
language sql stable security invoker set search_path = '' as $$
  select filename, path from flashcards.media where filename = any(p_names);
$$;

-- Saves one answer: the log entry and the card's new schedule, together.
create function flashcards.answer_card(p_request uuid, p_card bigint, p_reps integer, p_after jsonb, p_review jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  c flashcards.cards;
  a flashcards.cards := jsonb_populate_record(null::flashcards.cards, p_after);
  r flashcards.reviews := jsonb_populate_record(null::flashcards.reviews, p_review);
begin
  select * into c from flashcards.cards where id = p_card for update;
  if exists (select 1 from flashcards.reviews where request_id = p_request) then return; end if;
  -- p_reps is how often the screen thought the card had been answered.
  if c.id is null or c.reps <> p_reps or a.reps <> p_reps + 1 then
    raise exception 'card changed elsewhere';
  end if;
  insert into flashcards.reviews (card_id, reviewed_at, rating, kind, interval, last_interval, duration_ms, request_id, card_before)
  values (p_card, r.reviewed_at, r.rating, r.kind, r.interval, r.last_interval, r.duration_ms, p_request,
    to_jsonb(c) - '{id,user_id,note_id,deck_id,template_ord,anki_id,suspended}'::text[]);
  update flashcards.cards set state = a.state, due_at = a.due_at, due_on = a.due_on, interval_days = a.interval_days,
    steps_left = a.steps_left, stability = a.stability, difficulty = a.difficulty,
    last_review_at = a.last_review_at, reps = a.reps, lapses = a.lapses
  where id = p_card;
end $$;

create function flashcards.undo_answer(p_request uuid) returns void
language plpgsql security invoker set search_path = '' as $$
declare
  r flashcards.reviews;
  b flashcards.cards;
begin
  select * into r from flashcards.reviews where request_id = p_request;
  if r.id is null then return; end if;  -- already undone
  b := jsonb_populate_record(null::flashcards.cards, r.card_before);
  update flashcards.cards set state = b.state, due_at = b.due_at, due_on = b.due_on, interval_days = b.interval_days,
    steps_left = b.steps_left, stability = b.stability, difficulty = b.difficulty,
    last_review_at = b.last_review_at, reps = b.reps, lapses = b.lapses
  where id = r.card_id and reps = b.reps + 1;
  if not found then raise exception 'card changed elsewhere'; end if;
  delete from flashcards.reviews where id = r.id;
end $$;

create function flashcards.set_suspended(p_card bigint, p_suspended boolean) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  update flashcards.cards set suspended = p_suspended where id = p_card;
  if not found then raise exception 'card changed elsewhere'; end if;
end $$;

create function flashcards.edit_note(p_note bigint, p_fields jsonb) returns void
language plpgsql security invoker set search_path = '' as $$
begin
  update flashcards.notes set fields = p_fields where id = p_note;
  if not found then raise exception 'card changed elsewhere'; end if;
end $$;

revoke execute on all functions in schema flashcards from public;
grant execute on all functions in schema flashcards to authenticated;

commit;
