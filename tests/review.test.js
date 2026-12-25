import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openDb, as, USERS } from './fake-supabase.js'

const [me, other] = Object.values(USERS), day = '2026-12-24'
const rpc = async (db, uid, name, args) => (await as(db, uid, (tx) => tx.query(
  `select flashcards.${name}(${Object.keys(args).map((k, i) => `${k} => $${i + 1}`)}) r`, Object.values(args)))).rows[0]?.r
async function deck(db, name, cards) {
  await as(db, me, async (tx) => {
    await tx.exec('set local search_path = flashcards')
    await tx.query(`insert into note_types (name, anki_id, field_names, templates) values ('Basic', 1, '{Front}', '[{"name":"A"},{"name":"B"}]') on conflict do nothing`)
    const { rows: [d] } = await tx.query(`insert into decks (name) values ($1) returning id`, [name])
    for (const c of cards) {
      const { rows: [n] } = await tx.query(`insert into notes (note_type_id, fields) select id, $1 from note_types returning id`, [{ Front: c.f }])
      await tx.query(`insert into cards (note_id, deck_id, state, new_position, due_on, due_at, template_ord, stability, difficulty, interval_days, reps, suspended)
        values ($1, $2, $3, $4, $5, $6, $7, 5, 5, 3, $8, $9)`,
      [n.id, d.id, c.state ?? 'new', c.pos ?? null, c.on ?? null, c.at ?? null, c.ord ?? 0, c.state ? 1 : 0, !!c.suspended])
    }
  })
  return (await db.query('select id from flashcards.decks where name = $1', [name])).rows[0].id
}
const card = async (db) => (await db.query('select * from flashcards.cards')).rows[0]
const after = { state: 'review', due_on: '2027-01-01', interval_days: 8, steps_left: 0, stability: 9, difficulty: 5, last_review_at: `${day}T12:00:00Z`, reps: 2, lapses: 0 }
const log = { reviewed_at: `${day}T12:00:00Z`, rating: 3, kind: 1, interval: 8, last_interval: 3, duration_ms: 900 }

test('the queue covers subdecks, in order, without suspended or future cards', async () => {
  const db = await openDb()
  const root = await deck(db, 'A', [{ f: 'n2', pos: 2 }, { f: 'n1', pos: 1 }, { f: 'second type', pos: 0, ord: 1 }, { f: 'hidden', pos: 0, suspended: true }])
  await deck(db, 'A::B', [{ f: 'late', state: 'review', on: '2026-12-20' }, { f: 'today', state: 'review', on: day },
    { f: 'tomorrow', state: 'review', on: '2026-12-25' }, { f: 'step', state: 'learning', at: `${day}T12:00:00Z` }])
  await deck(db, 'A2', [{ f: 'elsewhere', pos: 0 }])
  const q = await rpc(db, me, 'study_queue', { p_deck: root, p_today: day })
  const names = Object.fromEntries((await db.query(`select c.id, n.fields->>'Front' f from flashcards.cards c join flashcards.notes n on n.id = c.note_id`)).rows.map((r) => [r.id, r.f]))
  // New at 1/4, 2/4, 3/4 of the way through; due at 1/3 and 2/3.
  assert.deepEqual(q.main.map((c) => names[c.id]), ['n1', 'late', 'n2', 'today', 'second type'])
  assert.deepEqual(q.learning.map((c) => names[c.id]), ['step'])
  assert.deepEqual([q.new_total, q.due_total], [3, 2])
  assert.deepEqual((await rpc(db, other, 'study_queue', { p_deck: root, p_today: day })).main, [])
  assert.deepEqual((await rpc(db, me, 'suspended_cards', {})).map((c) => c.fields.Front), ['hidden'])
  assert.equal((await rpc(db, me, 'review_cards', { p_ids: [q.main[4].id] }))[0].template.name, 'B')
})

test('an answer saves once, undo restores the card exactly', async () => {
  const db = await openDb()
  await deck(db, 'A', [{ f: 'x', state: 'review', on: day }])
  const before = await card(db), p_request = randomUUID()
  const args = { p_request, p_card: before.id, p_reps: 1, p_after: after, p_review: log }
  await rpc(db, me, 'answer_card', args)
  await rpc(db, me, 'answer_card', args) // the reply was lost and the phone retried
  assert.equal((await db.query('select 1 from flashcards.reviews')).rows.length, 1)
  assert.equal((await card(db)).interval_days, 8)
  await assert.rejects(rpc(db, me, 'answer_card', { ...args, p_request: randomUUID() }), /changed elsewhere/) // stale second screen
  await assert.rejects(rpc(db, other, 'answer_card', { ...args, p_request: randomUUID(), p_reps: 2, p_after: { ...after, reps: 3 } }), /changed elsewhere/)
  await rpc(db, me, 'set_suspended', { p_card: before.id, p_suspended: true })
  await rpc(db, me, 'undo_answer', { p_request })
  assert.deepEqual(await card(db), { ...before, suspended: true })
  assert.equal((await db.query('select 1 from flashcards.reviews')).rows.length, 0)
  await rpc(db, me, 'undo_answer', { p_request }) // repeating it is harmless
})

test('only the last answer to a card can be undone', async () => {
  const db = await openDb()
  await deck(db, 'A', [{ f: 'x', state: 'review', on: day }])
  const { id } = await card(db), first = randomUUID()
  await rpc(db, me, 'answer_card', { p_request: first, p_card: id, p_reps: 1, p_after: after, p_review: log })
  await rpc(db, me, 'answer_card', { p_request: randomUUID(), p_card: id, p_reps: 2, p_after: { ...after, reps: 3 }, p_review: log })
  await assert.rejects(rpc(db, me, 'undo_answer', { p_request: first }), /changed elsewhere/)
  assert.equal((await db.query('select 1 from flashcards.reviews')).rows.length, 2)
})

test('nobody else can edit or suspend', async () => {
  const db = await openDb()
  await deck(db, 'A', [{ f: 'x', pos: 1 }])
  const c = await card(db)
  await assert.rejects(rpc(db, other, 'edit_note', { p_note: c.note_id, p_fields: {} }), /changed elsewhere/)
  await assert.rejects(rpc(db, other, 'set_suspended', { p_card: c.id, p_suspended: true }), /changed elsewhere/)
  await assert.rejects(rpc(db, null, 'suspended_cards', {}), /permission denied/)
  await rpc(db, me, 'edit_note', { p_note: c.note_id, p_fields: { Front: 'fixed' } })
  assert.equal((await rpc(db, me, 'review_cards', { p_ids: [c.id] }))[0].fields.Front, 'fixed')
})
