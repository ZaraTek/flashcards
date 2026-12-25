import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openDb as openProject, setupSql, as, USERS } from './fake-supabase.js'

const [me, other] = Object.values(USERS)
const openDb = async () => { const db = await openProject(); await db.exec('set search_path = flashcards'); return db }
const TABLES = ['settings', 'decks', 'note_types', 'notes', 'cards', 'reviews', 'media', 'import_staging']
const day = '2026-12-24', at = '2026-12-24T12:00:00Z'
const bundle = (over = {}) => ({
  settings: [{ timezone: 'UTC', rollover_hour: 4, desired_retention: 0.85, learning_steps_min: [1, 10], relearning_steps_min: [10], max_interval_days: 36500 }],
  decks: [{ anki_id: 1, name: 'D', new_per_day: 5, reviews_per_day: 50 }, { anki_id: 2, name: 'Old', new_per_day: 5, reviews_per_day: 50 }],
  note_types: [{ anki_id: 7, name: 'Basic', field_names: ['Front'], css: '', templates: [] }],
  notes: [{ anki_id: 10, note_type_anki_id: 7, fields: { Front: 'şey' }, tags: ['x'], created_at: at }],
  cards: [{ anki_id: 20, note_anki_id: 10, deck_anki_id: 1, template_ord: 0, state: 'review', suspended: false, due_on: day,
    interval_days: 3, steps_left: 0, stability: 3.5, difficulty: 5, reps: 1, lapses: 0 }],
  reviews: [{ anki_id: 30, card_anki_id: 20, reviewed_at: at, rating: 3, kind: 1, interval: 3, last_interval: 1, duration_ms: 9 },
    { anki_id: 31, card_anki_id: 999, reviewed_at: at, rating: 1, kind: 1, interval: 3, last_interval: 1, duration_ms: 9 }],
  ...over,
})
async function run(db, b, expected) {
  const id = randomUUID()
  for (const [kind, rows] of Object.entries(b)) for (const row of rows)
    await as(db, me, (tx) => tx.query('insert into import_staging (import_id, kind, row) values ($1,$2,$3)', [id, kind, row]))
  expected ??= Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v.length]))
  return (await as(db, me, (tx) => tx.query('select finish_import($1,$2) r', [id, expected]))).rows[0].r
}
const one = async (db, sql) => (await db.query(sql)).rows[0]

test('only the owner can see or change anything', async () => {
  const db = await openDb()
  await run(db, bundle())
  await as(db, me, (tx) => tx.query(`insert into media (filename, path, sha1, bytes) values ('a', 'b', 'c', 1)`))
  await as(db, me, (tx) => tx.query(`insert into import_staging values ($1, $2, 'notes', '{}')`, [me, randomUUID()]))
  for (const t of TABLES) {
    assert.ok((await as(db, me, (tx) => tx.query(`select 1 from ${t}`))).rows.length, `${t} has data to hide`)
    assert.equal((await as(db, other, (tx) => tx.query(`select 1 from ${t}`))).rows.length, 0, `${t} visible to another user`)
    await assert.rejects(as(db, null, (tx) => tx.query(`select 1 from flashcards.${t}`)), /permission denied/)
  }
  await as(db, other, (tx) => tx.query(`delete from notes`))
  assert.equal((await one(db, 'select count(*)::int n from notes')).n, 1)
  await assert.rejects(as(db, other, (tx) => tx.query(`insert into decks (user_id, name) values ($1, 'x')`, [me])), /row-level security/)
  await assert.rejects(as(db, other, (tx) => tx.query(`insert into storage.objects values ('flashcards-media', $1)`, [`${me}/x.mp3`])), /row-level security/)
  await as(db, me, (tx) => tx.query(`insert into storage.objects values ('flashcards-media', $1)`, [`${me}/x.mp3`]))
  await assert.rejects(as(db, null, (tx) => tx.query(`select * from flashcards.deck_counts('${day}')`)), /permission denied/)
})

test('re-import replaces Anki cards and keeps what the app made', async () => {
  const db = await openDb()
  assert.deepEqual(await run(db, bundle()), { notes: 1, cards: 1, reviews: 2 })
  await as(db, me, async (tx) => {
    await tx.query(`update settings set desired_retention = 0.95`)
    await tx.query(`insert into reviews (card_id, rating, kind) select id, 3, 1 from cards`)
    const { rows: [n] } = await tx.query(`insert into notes (note_type_id, fields) select id, '{"Front":"mine"}' from note_types returning id`)
    const { rows: [c] } = await tx.query(`insert into cards (note_id, deck_id) select $1, id from decks where name = 'D' returning id`, [n.id])
    await tx.query(`insert into reviews (card_id, rating, kind) values ($1, 4, 0)`, [c.id])
  })
  // Renamed one deck and deleted the other in Anki.
  const next = bundle({ decks: [{ anki_id: 1, name: 'Renamed', new_per_day: 5, reviews_per_day: 50 }] })
  assert.deepEqual(await run(db, next), { notes: 1, cards: 1, reviews: 2 })
  assert.equal((await one(db, `select d.name from cards c join notes n on n.id = c.note_id join decks d on d.id = c.deck_id where n.source = 'app'`)).name, 'Renamed')
  assert.equal((await one(db, 'select count(*)::int n from decks')).n, 1)
  assert.equal((await one(db, 'select count(*)::int n from reviews where anki_id is null')).n, 1, 'only the app card keeps its trial review')
  assert.ok(Math.abs((await one(db, 'select desired_retention r from settings')).r - 0.95) < 1e-6)
})

test('an incomplete or broken import changes nothing', async () => {
  const db = await openDb()
  await run(db, bundle())
  await assert.rejects(run(db, bundle({ cards: [] }), { settings: 1, decks: 2, note_types: 1, notes: 1, cards: 1, reviews: 2 }), /do not match/)
  const bad = bundle(); bad.cards[0].deck_anki_id = 404
  await assert.rejects(run(db, bad), /deck_id/)
  assert.deepEqual(await one(db, `select (select count(*)::int from cards) c, (select count(*)::int from reviews) r`), { c: 1, r: 2 })
})

test("the other app's users can't add flashcards or touch the files", async () => {
  const db = await openDb()
  for (const t of ['decks (name)', 'media (filename, path, sha1, bytes)']) {
    const values = t.startsWith('decks') ? `('x')` : `('a', 'b', 'c', 1)`
    await assert.rejects(as(db, other, (tx) => tx.query(`insert into ${t} values ${values}`)), /row-level security/)
  }
  await as(db, me, (tx) => tx.query(`insert into storage.objects values ('flashcards-media', $1)`, [`${me}/x.mp3`]))
  const files = async (uid) => (await as(db, uid, (tx) => tx.query('select name from storage.objects order by name'))).rows.map((r) => r.name)
  // Their app allows everyone to read all files; ours must stay hidden, theirs must stay visible.
  assert.deepEqual(await files(other), ['theirs.png'])
  assert.deepEqual(await files(null), ['theirs.png'])
  assert.deepEqual(await files(me), [`${me}/x.mp3`, 'theirs.png'])
  await assert.rejects(as(db, other, (tx) => tx.query(`insert into storage.objects values ('flashcards-media', $1)`, [`${other}/x.mp3`])), /row-level security/)
  await assert.rejects(as(db, other, (tx) => tx.query(`update storage.objects set bucket_id = 'flashcards-media'`)), /row-level security/)
  await as(db, other, (tx) => tx.query(`delete from storage.objects where bucket_id = 'flashcards-media'`))
  assert.equal((await files(me)).length, 2)
  await as(db, other, (tx) => tx.query(`insert into storage.objects values ('media', 'more.png')`))
  await as(db, null, (tx) => tx.query(`insert into storage.objects values ('media', 'anon.png')`))
})

const everythingElse = async (db) => (await db.query(`select
  (select jsonb_agg(to_jsonb(p) order by schemaname, tablename, policyname) from pg_policies p
    where schemaname <> 'flashcards' and policyname not in ('flashcards_owner', 'flashcards_block_others')) policies,
  (select jsonb_agg(jsonb_build_array(n.nspname, c.relname, c.relacl::text, c.relrowsecurity) order by n.nspname, c.relname)
    from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname in ('public', 'storage', 'auth')) tables,
  (select jsonb_agg(jsonb_build_array(n.nspname, n.nspacl::text) order by n.nspname) from pg_namespace n where n.nspname in ('public', 'storage', 'auth')) schemas,
  (select jsonb_agg(jsonb_build_array(n.nspname, p.proname, p.proacl::text, p.prosrc) order by n.nspname, p.proname)
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname in ('public', 'storage', 'auth')) functions,
  (select jsonb_agg(to_jsonb(b)) from storage.buckets b where id <> 'flashcards-media') buckets,
  (select jsonb_agg(to_jsonb(o)) from storage.objects o) files,
  (select jsonb_agg(to_jsonb(x)) from public.notes x) notes`)).rows[0]

test('setup and import leave the other app exactly as it was', async () => {
  const db = await openProject(null)
  const before = await everythingElse(db)
  await db.exec(setupSql('TEST@example.test'))
  await db.exec('set search_path = flashcards')
  await run(db, bundle())
  assert.deepEqual(await everythingElse(db), before)
})

test('setup changes nothing if the email is wrong or it already ran', async () => {
  const db = await openProject(null)
  await assert.rejects(db.exec(setupSql('nobody@example.test')), /exactly one login/)
  await db.exec('rollback')
  assert.equal((await db.query(`select 1 from pg_namespace where nspname = 'flashcards'`)).rows.length, 0)
  await db.exec(setupSql('test@example.test'))
  await db.exec('set search_path = flashcards')
  await run(db, bundle())
  await assert.rejects(db.exec(setupSql('test@example.test')), /already exists/)
  await db.exec('rollback')
  assert.equal((await db.query('select 1 from notes')).rows.length, 1)
})
