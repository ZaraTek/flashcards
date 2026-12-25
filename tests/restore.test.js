import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openDb, script, as, USERS } from './fake-supabase.js'

const [me, other] = Object.values(USERS), old = '99999999-9999-4999-8999-999999999999'
const call = (db, uid, sql, args = []) => as(db, uid, async (tx) => (await tx.query(sql, args)).rows)
const copy = {
  settings: [{ user_id: old, timezone: 'UTC', desired_retention: 0.8 }],
  decks: [{ id: 40, user_id: old, name: 'A', anki_id: 7, new_per_day: 3, no_such_column: 1 }],
  note_types: [{ id: 5, user_id: old, name: 'Basic', field_names: ['Front'], templates: [] }],
  notes: [{ id: 90, user_id: old, note_type_id: 5, source: 'app', fields: { Front: 'ş' }, tags: ['x'] }],
  cards: [{ id: 300, user_id: old, note_id: 90, deck_id: 40, state: 'new' }],
  reviews: [{ id: 8, user_id: old, card_id: 300, rating: 3, kind: 0 }],
  media: [{ user_id: old, filename: 'a.mp3', path: `${old}/abc.mp3`, sha1: 'abc', bytes: 1 }],
}
async function stage(db, uid, rows) {
  const id = randomUUID()
  for (const [kind, list] of Object.entries(rows)) for (const row of list)
    await call(db, uid, 'insert into flashcards.restore_staging (restore_id, kind, row) values ($1, $2, $3)', [id, kind, row])
  return id
}
const counts = (rows) => Object.fromEntries(Object.entries(rows).map(([k, v]) => [k, v.length]))
const finish = (db, uid, id, n) => call(db, uid, 'select flashcards.finish_restore($1, $2) r', [id, n])

test('a restore moves everything to the new login, and new rows follow on', async () => {
  const db = await openDb()
  await db.exec(script('restore')); await db.exec(script('restore'))
  await call(db, me, `insert into flashcards.decks (name) values ('will go')`)
  assert.deepEqual((await finish(db, me, await stage(db, me, copy), counts(copy)))[0].r, { decks: 1, notes: 1, cards: 1, reviews: 1 })
  const [deck] = await call(db, me, 'select * from flashcards.decks')
  assert.deepEqual([deck.id, deck.name, deck.new_per_day, deck.archived, deck.user_id], [40, 'A', 3, false, me])
  assert.equal((await call(db, me, 'select path from flashcards.media'))[0].path, `${me}/abc.mp3`)
  assert.equal((await call(db, me, `select flashcards.create_deck('B') id`))[0].id, 41)
  assert.equal((await db.query('select count(*)::int n from flashcards.restore_staging')).rows[0].n, 0)
})

test('a restore that is incomplete, broken or from someone else changes nothing', async () => {
  const db = await openDb()
  await db.exec(script('restore'))
  await call(db, me, `insert into flashcards.settings (timezone) values ('UTC')`)
  await call(db, me, `insert into flashcards.decks (name) values ('mine')`)
  await assert.rejects(finish(db, me, await stage(db, me, copy), { ...counts(copy), cards: 2 }), /do not match/)
  await assert.rejects(finish(db, me, randomUUID(), {}), /do not match/)
  const broken = { ...copy, cards: [{ ...copy.cards[0], deck_id: 1234 }] }
  await assert.rejects(finish(db, me, await stage(db, me, broken), counts(broken)), /foreign key/)
  await assert.rejects(finish(db, other, await stage(db, other, copy), counts(copy)), /row-level security/)
  await assert.rejects(finish(db, null, randomUUID(), {}), /permission denied/)
  await assert.rejects(call(db, null, 'select * from flashcards.restore_staging'), /permission denied/)
  assert.deepEqual((await call(db, me, 'select name from flashcards.decks')).map((d) => d.name), ['mine'])
})
