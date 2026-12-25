import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openDb, script, as, USERS } from './fake-supabase.js'
import { deckTree } from '../web/src/study.ts'

const [me, other] = Object.values(USERS), day = '2026-12-24'
const call = (db, uid, sql, args = []) => as(db, uid, async (tx) => (await tx.query(sql, args)).rows)
const queue = async (db, deck) => (await call(db, me, 'select flashcards.study_queue($1, $2) q', [deck, day]))[0].q
const tree = async (db) => deckTree((await call(db, me, 'select * from flashcards.deck_counts($1)', [day])).map((r) =>
  ({ ...r, new_count: +r.new_count, learning_count: +r.learning_count, due_count: +r.due_count, total: +r.total, new_today: +r.new_today, reviewed_today: +r.reviewed_today })))
const limit = (db, id, n, uid = me) => call(db, uid, 'select flashcards.set_new_limit($1, $2)', [id, n])

/** decks: name -> number of new cards */
async function fill(db, decks) {
  const ids = {}
  await as(db, me, async (tx) => {
    await tx.exec('set local search_path = flashcards')
    await tx.query(`insert into settings (timezone) values ('America/New_York')`)
    await tx.query(`insert into note_types (name, field_names, templates) values ('Basic', '{Front}', '[]')`)
    await tx.query(`insert into notes (note_type_id, fields) select id, '{}' from note_types`)
    for (const [name, n] of Object.entries(decks)) {
      ids[name] = (await tx.query('insert into decks (name, new_per_day) values ($1, 9999) returning id', [name])).rows[0].id
      await tx.query(`insert into cards (note_id, deck_id, new_position, template_ord) select n.id, $1, i, i % 2 from notes n, generate_series(1, $2::int) i`, [ids[name], n])
    }
  })
  return ids
}
async function study(db, card, at, request = randomUUID()) {
  await call(db, me, 'select flashcards.answer_card($1, $2, 0, $3, $4)', [request, card,
    { state: 'review', due_on: '2027-02-01', interval_days: 9, steps_left: 0, stability: 9, difficulty: 5, last_review_at: at, reps: 1, lapses: 0 },
    { reviewed_at: at, rating: 3, kind: 0, interval: 9, last_interval: 0, duration_ms: 1 }])
  return request
}

test('each deck has its own limit, and studying or undoing a new card changes what is left', async () => {
  const db = await openDb(), id = await fill(db, { A: 5, B: 5, C: 5 })
  await limit(db, id.A, 2); await limit(db, id.B, 0)
  assert.deepEqual((await tree(db)).map((d) => [d.new_count, d.new_total]), [[2, 5], [0, 5], [5, 5]])
  const [first] = (await queue(db, id.A)).main
  await study(db, first.id, '2026-12-24T08:59:00Z') // 3:59am in New York: still yesterday
  assert.equal((await queue(db, id.A)).new_total, 2)
  const request = await study(db, (await queue(db, id.A)).main[0].id, '2026-12-24T15:00:00Z')
  assert.equal((await queue(db, id.A)).new_total, 1)
  await call(db, me, 'select flashcards.undo_answer($1)', [request])
  assert.equal((await queue(db, id.A)).new_total, 2)
  await limit(db, id.A, null)
  assert.equal((await queue(db, id.A)).new_total, 4)
})

test('reviews are never held back by a limit on new cards', async () => {
  const db = await openDb(), id = await fill(db, { A: 3 })
  const [c] = (await queue(db, id.A)).main
  await study(db, c.id, '2026-12-01T15:00:00Z')
  await db.exec(`update flashcards.cards set due_on = '${day}' where state = 'review'`)
  await limit(db, id.A, 0)
  const q = await queue(db, id.A)
  assert.deepEqual([q.new_total, q.due_total], [0, 1])
})

test('the queue keeps to every limit, and the deck list shows the same numbers', async () => {
  const names = ['A', 'A::x', 'A::x::1', 'A::x::2', 'A::y', 'A b', 'L::z']
  let seed = 7
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n
  for (let round = 0; round < 4; round++) {
    const db = await openDb(), id = await fill(db, Object.fromEntries(names.map((n) => [n, rnd(9)])))
    for (const q of (await queue(db, id.A)).main.slice(0, rnd(4))) await study(db, q.id, '2026-12-24T15:00:00Z')
    for (let k = 0; k < 5; k++) {
      const limits = Object.fromEntries(names.map((n) => [n, rnd(3) ? rnd(8) : null]))
      for (const n of names) await limit(db, id[n], limits[n])
      for (const n of names) await call(db, me, 'select flashcards.set_archived($1, $2)', [id[n], rnd(5) === 0])
      const rows = await tree(db)
      const home = Object.fromEntries((await db.query('select c.id, d.name from flashcards.cards c join flashcards.decks d on d.id = c.deck_id')).rows.map((r) => [r.id, r.name]))
      for (const d of rows) {
        const q = await queue(db, d.deck_id)
        assert.equal(q.main.length, d.new_count, `${d.name} ${JSON.stringify(limits)}`)
        for (const e of rows) if (limits[e.name] !== null) {
          const inside = q.main.filter((c) => home[c.id] === e.name || home[c.id].startsWith(e.name + '::')).length
          assert.ok(inside <= Math.max(0, limits[e.name] - e.new_today), `${e.name} over its limit from ${d.name}`)
        }
      }
    }
  }
})

test('only the owner can set a limit, and the script can be run twice', async () => {
  const db = await openDb(), id = await fill(db, { A: 5 })
  await limit(db, id.A, 3)
  await assert.rejects(limit(db, id.A, 1, other), /deck not found/)
  await assert.rejects(limit(db, id.A, 1, null), /permission denied/)
  await assert.rejects(limit(db, id.A, -1), /below 0/)
  await db.exec(script('update'))
  assert.equal((await queue(db, id.A)).new_total, 3)
  await assert.rejects(limit(db, id.A, 1, null), /permission denied/)
})

test('archiving hides a deck and its subdecks from the list and its parent, until it is restored', async () => {
  const db = await openDb(), id = await fill(db, { A: 2, 'A::x': 3, 'A::x::1': 4, 'A x': 5 })
  const archive = (on, uid = me) => call(db, uid, 'select flashcards.set_archived($1, $2)', [id['A::x'], on])
  await archive(true)
  const show = async () => (await tree(db)).map((d) => [d.name, d.archived, d.new_count])
  assert.deepEqual(await show(), [['A', false, 2], ['A::x', true, 0], ['A::x::1', true, 0], ['A x', false, 5]])
  assert.equal((await queue(db, id.A)).new_total, 2)
  await assert.rejects(archive(false, other), /deck not found/)
  await archive(false)
  assert.deepEqual((await show())[0], ['A', false, 9])
  assert.equal((await queue(db, id.A)).new_total, 9)
})

const place = (db, id, parent, label, uid = me) => call(db, uid, 'select flashcards.place_deck($1, $2, $3)', [id, parent, label])
const remove = (db, id, cards, uid = me) => call(db, uid, 'select flashcards.delete_deck($1, $2)', [id, cards])
const names = async (db) => (await db.query('select name from flashcards.decks order by name collate "C"')).rows.map((r) => r.name)

test('a deck can be renamed and moved, and its subdecks and cards go with it', async () => {
  const db = await openDb(), id = await fill(db, { A: 1, 'A::x': 2, 'A::x::1': 3, 'A x': 4, B: 5, 'B::y': 1 })
  await place(db, id['A::x'], id.B, 'z')
  assert.deepEqual(await names(db), ['A', 'A x', 'B', 'B::y', 'B::z', 'B::z::1'])
  assert.equal((await queue(db, id.B)).new_total, 11)
  await place(db, id['A::x'], null, ' x ')
  await place(db, id.A, id.A && null, 'Ä%_')
  assert.deepEqual(await names(db), ['A x', 'B', 'B::y', 'x', 'x::1', 'Ä%_'])
  await assert.rejects(place(db, id.B, id['B::y'], 'B'), /inside itself/)
  await assert.rejects(place(db, id.B, id.B, 'B'), /inside itself/)
  await assert.rejects(place(db, id.B, null, 'x'), /already have/)
  for (const bad of ['', ' ', 'a::b', ':a', 'a:']) await assert.rejects(place(db, id.B, null, bad), /can't be used/)
  await assert.rejects(place(db, id.B, 999, 'B'), /deck not found/)
  await assert.rejects(place(db, id.B, null, 'C', other), /deck not found/)
  await assert.rejects(place(db, id.B, null, 'C', null), /permission denied/)
  assert.deepEqual(await names(db), ['A x', 'B', 'B::y', 'x', 'x::1', 'Ä%_'])
})

test('deleting takes the subdecks and cards, but keeps the history and notes used elsewhere', async () => {
  const db = await openDb(), id = await fill(db, { A: 2, 'A::x': 3, 'A x': 4 })
  await db.exec(`update flashcards.decks set anki_id = 77 where name = 'A::x';
    insert into flashcards.notes (user_id, note_type_id, fields) select user_id, id, '{"Front":"only here"}' from flashcards.note_types;
    update flashcards.cards set note_id = (select max(id) from flashcards.notes) where deck_id = ${id['A::x']}`)
  const card = (await queue(db, id['A::x'])).main[0].id
  await study(db, card, '2026-12-24T15:00:00Z')
  await assert.rejects(remove(db, id.A, 4), /has changed/)
  await assert.rejects(remove(db, id.A, 5, other), /deck not found/)
  await assert.rejects(remove(db, id.A, 5, null), /permission denied/)
  assert.equal((await names(db)).length, 3)
  await remove(db, id.A, 5)
  assert.deepEqual(await names(db), ['A x'])
  const n = async (sql) => (await db.query(`select count(*)::int n from flashcards.${sql}`)).rows[0].n
  assert.deepEqual([await n('cards'), await n('notes'), await n('reviews'), await n('reviews where card_id is null'), await n('deleted_decks where anki_id = 77')], [4, 1, 1, 1, 1])
  assert.equal((await call(db, other, 'select * from flashcards.deleted_decks')).length, 0)
  const s = (await call(db, me, 'select flashcards.stats($1, 30) s', [day]))[0].s
  assert.deepEqual(s.days.map((d) => [d.day, d.reviews]), [[day, 1]])
})

test('goals are kept per deck and for everything, and count every review', async () => {
  const db = await openDb(), id = await fill(db, { A: 3, 'A::x': 1 })
  const goal = (deck, n, uid = me) => call(db, uid, 'select flashcards.set_goal($1, $2)', [deck, n])
  await goal(id.A, 20); await goal(null, 50)
  for (const c of (await queue(db, id.A)).main.slice(0, 2)) await study(db, c.id, '2026-12-24T15:00:00Z')
  await db.exec(`insert into flashcards.reviews (user_id, card_id, reviewed_at, rating, kind) select user_id, card_id, reviewed_at, 3, 0 from flashcards.reviews limit 1`)
  const [a] = await call(db, me, `select goal, studied_today::int n from flashcards.deck_counts($1) where name = 'A'`, [day])
  const [x] = await call(db, me, `select goal, studied_today::int n from flashcards.deck_counts($1) where name = 'A::x'`, [day])
  assert.deepEqual([a.goal, x.goal, a.n + x.n], [20, null, 3])
  assert.equal((await call(db, me, 'select flashcards.stats($1, 30) s', [day]))[0].s.goal, 50)
  await goal(id.A, null)
  await assert.rejects(goal(id.A, 0), /check/)
  await assert.rejects(goal(id.A, 5, other), /deck not found/)
  await assert.rejects(goal(null, 5, other), /deck not found/)
})

test('stats count study days, recall and weak cards from the whole history', async () => {
  const db = await openDb(), id = await fill(db, { A: 3, B: 1, 'A::old': 1 })
  const cards = Object.fromEntries((await db.query('select d.name, array_agg(c.id order by c.id) ids from flashcards.cards c join flashcards.decks d on d.id = c.deck_id group by 1')).rows.map((r) => [r.name, r.ids]))
  const log = (card, at, rating, kind = 1, last = 5) => db.query(`insert into flashcards.reviews (user_id, card_id, reviewed_at, rating, kind, last_interval, duration_ms) values ($1,$2,$3,$4,$5,$6,2000)`, [me, card, at, rating, kind, last])
  const [weak, fine] = cards.A
  await log(weak, '2026-12-20T15:00:00Z', 3, 0, 0)
  await log(weak, '2026-12-21T15:00:00Z', 1); await log(weak, '2026-12-21T15:01:00Z', 1, 2)  // two misses, one day
  await log(weak, '2026-12-22T08:59:00Z', 1)                                                    // 3:59am: still the 21st
  await log(weak, '2026-12-23T15:00:00Z', 1, 1, 21)
  await log(fine, '2026-12-23T15:00:00Z', 4, 1, 40); await log(fine, '2026-12-23T15:05:00Z', 0, 4)  // rescheduled by hand
  await log(cards.B[0], '2025-01-05T15:00:00Z', 3, 0, 0)
  await log(null, '2026-12-23T15:00:00Z', 3)                                                    // its card was deleted
  await db.exec(`update flashcards.cards set state = 'review', due_on = '2026-12-30', interval_days = 30, stability = 9, difficulty = 5, last_review_at = '2026-12-23T15:00:00Z' where id = ${fine};
    update flashcards.decks set archived = true where name = 'A::old'`)
  const stats = async (deck) => (await call(db, me, 'select flashcards.stats($1, 30, $2) s', [day, deck]))[0].s
  const all = await stats(null), a = await stats(id.A)
  assert.deepEqual(all.days.map((d) => [d.day, d.reviews, d.new, d.young_ok, d.young, d.mature_ok, d.mature]), [
    ['2025-01-05', 1, 1, 0, 0, 0, 0], ['2026-12-20', 1, 1, 0, 0, 0, 0], ['2026-12-21', 3, 0, 0, 2, 0, 0], ['2026-12-23', 3, 1, 1, 1, 1, 2]])
  assert.equal(all.days[2].seconds, 6)
  assert.deepEqual(a.days.map((d) => d.reviews), [1, 3, 2])
  assert.deepEqual(a.weak, [{ card_id: weak, missed: 2, studied: 3 }])
  assert.deepEqual(a.cards, { new: 2, learning: 0, young: 0, mature: 1, suspended: 0 })
  assert.deepEqual(a.ahead, [[6, 9, 5, 1]])
  await assert.rejects(call(db, other, 'select flashcards.stats($1, 30)', [day]), /Import your cards/)
  await assert.rejects(call(db, null, 'select flashcards.stats($1, 30)', [day]), /permission denied/)
})

const reviewLimit = (db, id, n, uid = me) => call(db, uid, 'select flashcards.set_review_limit($1, $2)', [id, n])
/** Make a deck's first cards due for review, the first one longest overdue. */
const makeDue = (db, deck, n) => db.query(`update flashcards.cards c set state = 'review', interval_days = 5, stability = 5, difficulty = 5, due_on = date '${day}' - (100 - x.o)::int
  from (select id, row_number() over (order by id) o from flashcards.cards where deck_id = $1) x where x.id = c.id and x.o <= $2`, [deck, n])
const review = (db, card, at, request = randomUUID()) => call(db, me, 'select flashcards.answer_card($1, $2, 0, $3, $4)', [request, card,
  { state: 'review', due_on: '2027-02-01', interval_days: 9, steps_left: 0, stability: 9, difficulty: 5, last_review_at: at, reps: 1, lapses: 0 },
  { reviewed_at: at, rating: 3, kind: 1, interval: 9, last_interval: 5, duration_ms: 1 }]).then(() => request)

test('a review limit keeps the longest overdue cards, counts what is done today, and leaves the rest alone', async () => {
  const db = await openDb(), id = await fill(db, { A: 8, 'A::x': 6 })
  await makeDue(db, id.A, 4); await makeDue(db, id['A::x'], 4)
  await db.exec(`update flashcards.cards set state = 'relearning', due_on = '${day}' where id = (select max(id) from flashcards.cards where deck_id = ${id.A});
    update flashcards.cards set state = 'learning', due_at = now() where id = (select max(id) from flashcards.cards where deck_id = ${id['A::x']})`)
  const due = async (deck) => (await queue(db, deck)).main.filter((c) => c.kind === 'due').map((c) => c.id)
  assert.equal((await due(id.A)).length, 9, 'no limit to begin with')
  await reviewLimit(db, id.A, 3)
  const kept = await due(id.A), q = await queue(db, id.A)
  assert.equal(kept.length, 4, 'three reviews and the learning card')
  assert.deepEqual([q.due_total, q.new_total, q.learning.length], [4, 4, 1])
  const wait = (await db.query(`select count(*)::int n from flashcards.cards where state = 'review' and id <> all($1) and due_on < (select max(due_on) from flashcards.cards where state = 'review' and id = any($1))`, [kept])).rows[0].n
  assert.equal(wait, 0, 'nothing older is left waiting')
  assert.equal((await due(id['A::x'])).length, 3, 'also when the subdeck is opened alone')
  const first = kept[0]
  await review(db, first, '2026-12-24T08:59:00Z') // before 4am in New York: yesterday
  assert.equal((await queue(db, id.A)).due_total, 4)
  const request = await review(db, (await due(id.A))[0], '2026-12-24T15:00:00Z')
  assert.equal((await queue(db, id.A)).due_total, 3)
  await call(db, me, 'select flashcards.undo_answer($1)', [request])
  assert.equal((await queue(db, id.A)).due_total, 4)
  await reviewLimit(db, id.A, 0)
  assert.deepEqual([(await queue(db, id.A)).due_total, (await queue(db, id.A)).new_total], [1, 4])
  await reviewLimit(db, id.A, null)
  assert.equal((await queue(db, id.A)).due_total, 8)
  await assert.rejects(reviewLimit(db, id.A, -1), /below 0/)
  await assert.rejects(reviewLimit(db, id.A, 5, other), /deck not found/)
  await assert.rejects(reviewLimit(db, id.A, 5, null), /permission denied/)
})

test('with both kinds of limit in place, the queue and the deck list always agree', async () => {
  const names = ['A', 'A::x', 'A::x::1', 'A::x::2', 'A::y', 'A b']
  let seed = 11
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n
  for (let round = 0; round < 3; round++) {
    const db = await openDb(), id = await fill(db, Object.fromEntries(names.map((n) => [n, 4 + rnd(9)])))
    for (const n of names) await makeDue(db, id[n], rnd(8))
    for (const c of (await queue(db, id.A)).main.filter((c) => c.kind === 'due').slice(0, rnd(5))) await review(db, c.id, '2026-12-24T15:00:00Z')
    for (let k = 0; k < 6; k++) {
      const limits = Object.fromEntries(names.map((n) => [n, rnd(3) ? rnd(9) : null]))
      for (const n of names) { await reviewLimit(db, id[n], limits[n]); await limit(db, id[n], rnd(2) ? rnd(6) : null); await call(db, me, 'select flashcards.set_archived($1, $2)', [id[n], rnd(6) === 0]) }
      const rows = await tree(db), home = Object.fromEntries((await db.query('select c.id, d.name from flashcards.cards c join flashcards.decks d on d.id = c.deck_id')).rows.map((r) => [r.id, r.name]))
      for (const d of rows) {
        const q = await queue(db, d.deck_id), due = q.main.filter((c) => c.kind === 'due')
        assert.deepEqual([q.main.length - due.length, due.length], [d.new_count, d.due_count], `${d.name} ${JSON.stringify(limits)}`)
        for (const e of rows) if (limits[e.name] !== null)
          assert.ok(due.filter((c) => home[c.id] === e.name || home[c.id].startsWith(e.name + '::')).length <= Math.max(0, limits[e.name] - e.reviewed_today))
      }
    }
  }
})
