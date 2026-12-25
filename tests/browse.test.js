import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openDb, as, script, USERS } from './fake-supabase.js'

const [me, other] = Object.values(USERS), day = '2026-12-24'
const call = (db, uid, sql, args = []) => as(db, uid, async (tx) => (await tx.query(sql, args)).rows)
async function browse(db, args = {}, uid = me) {
  const all = { p_today: day, ...args }, names = Object.keys(all)
  return (await call(db, uid, `select flashcards.browse(${names.map((n, i) => `${n} => $${i + 1}`)}) b`, Object.values(all)))[0].b
}
const fronts = async (db, args) => (await browse(db, args)).rows.map((r) => r.front)

async function fill() {
  const db = await openDb(), decks = {}, notes = {}
  await as(db, me, async (tx) => {
    await tx.exec('set local search_path = flashcards')
    await tx.query(`insert into settings (timezone) values ('America/New_York')`)
    await tx.query(`insert into note_types (name, field_names, templates) values ('Basic', '{Front,Back}', '[{"name":"One","front":"{{Front}}","back":"{{Back}}"},{"name":"Two","front":"{{Back}}","back":"{{Front}}"}]')`)
    for (const name of ['A', 'A::x', 'B']) decks[name] = (await tx.query('insert into decks (name) values ($1) returning id', [name])).rows[0].id
    const add = async (front, back, tags, ...cards) => {
      const id = notes[front] = (await tx.query(`insert into notes (note_type_id, fields, tags, created_at) select id, $1, $2, now() + make_interval(secs => $3) from note_types returning id`,
        [{ Front: front, Back: back }, tags, Object.keys(notes).length])).rows[0].id
      for (const [i, [deck, more]] of cards.entries()) {
        const c = { state: 'new', suspended: false, due_on: null, due_at: null, missed: 0, ...more }
        await tx.query('insert into cards (note_id, deck_id, template_ord, state, suspended, due_on, due_at) values ($1, $2, $3, $4, $5, $6, $7)',
          [id, decks[deck], i, c.state, c.suspended, c.due_on, c.due_at])
        await tx.query(`insert into reviews (card_id, reviewed_at, rating, kind) select (select max(id) from cards), '2026-01-01', 1, 0 from generate_series(1, $1::int)`, [c.missed])
      }
    }
    await add('şiş', 'skewer', ['food'], ['A', {}], ['B', { state: 'review', due_on: '2026-12-20', missed: 4 }])
    await add('Işık', 'light [sound:sis.mp3]', [], ['A::x', { state: 'review', due_on: '2027-01-05', missed: 1 }])
    await add('wo<b>rd</b>&nbsp;one', 'a &lt;tag&gt; &amp; more<br>second line', ['v', 'food'], ['B', { suspended: true }])
    await add('light', 'işık, sis', [], ['B', { state: 'learning', due_at: '2026-12-25T06:00:00Z' }])
  })
  return { db, decks, notes }
}

test('searching ignores case, Turkish letters and formatting, and puts the best match first', async () => {
  const { db } = await fill()
  assert.deepEqual(await fronts(db), ['light', 'word one', 'Işık', 'şiş'])
  assert.deepEqual(await fronts(db, { p_search: 'SIS' }), ['şiş', 'light'], 'not the sound file name')
  assert.deepEqual(await fronts(db, { p_search: 'ışık' }), ['Işık', 'light'])
  assert.deepEqual(await fronts(db, { p_search: ' light ' }), ['light', 'Işık'])
  assert.deepEqual(await fronts(db, { p_search: 'word second' }), ['word one'], 'words from different fields')
  assert.deepEqual(await fronts(db, { p_search: '<tag> &' }), ['word one'])
  for (const p_search of ['nbsp', 'mp3', 'br', '%', '_', "'", '\\']) assert.deepEqual(await fronts(db, { p_search }), [], p_search)
  assert.equal((await browse(db)).rows[1].meaning, 'a <tag> & more second line')
})

test('deck and state filters look at the same card, and tags at the word', async () => {
  const { db, decks } = await fill()
  assert.deepEqual(await fronts(db, { p_deck: decks.A }), ['Işık', 'şiş'], 'subdecks too')
  assert.deepEqual(await fronts(db, { p_state: 'due' }), ['şiş'])
  assert.deepEqual(await fronts(db, { p_state: 'due', p_deck: decks.A }), [], 'its due card is in B')
  const [row] = (await browse(db, { p_deck: decks.A, p_state: 'new' })).rows
  assert.deepEqual([row.front, row.cards, row.decks, row.due, row.missed], ['şiş', 1, [decks.A], null, 0])
  assert.deepEqual(await fronts(db, { p_state: 'suspended' }), ['word one'])
  assert.deepEqual(await fronts(db, { p_state: 'new' }), ['şiş'], 'suspended cards are not new')
  assert.deepEqual(await fronts(db, { p_state: 'learning' }), ['light'])
  assert.equal((await browse(db, { p_state: 'learning' })).rows[0].due, '2026-12-24', '1am still belongs to the day before')
  assert.deepEqual(await fronts(db, { p_tag: 'food' }), ['word one', 'şiş'])
  assert.deepEqual(await fronts(db, { p_tag: '' }), ['light', 'Işık'])
  assert.deepEqual(await fronts(db, { p_state: 'nonsense' }), [])
  await assert.rejects(browse(db, { p_deck: 999 }), /deck not found/)
})

test('sorting, pages and totals agree', async () => {
  const { db } = await fill()
  assert.deepEqual(await fronts(db, { p_sort: 'name' }), ['Işık', 'light', 'şiş', 'word one'])
  assert.deepEqual(await fronts(db, { p_sort: 'due' }), ['şiş', 'light', 'Işık', 'word one'])
  assert.deepEqual((await fronts(db, { p_sort: 'missed' })).slice(0, 2), ['şiş', 'Işık'])
  const seen = []
  for (let p_offset = 0; p_offset < 4; p_offset += 3) {
    const page = await browse(db, { p_sort: 'name', p_limit: 3, p_offset })
    assert.deepEqual([page.total, page.cards], [4, 5])
    seen.push(...page.rows.map((r) => r.front))
  }
  assert.deepEqual(seen, ['Işık', 'light', 'şiş', 'word one'])
})

test('weak means missed on two different days lately, as on the stats page', async () => {
  const { db, notes } = await fill()
  const miss = (front, ...at) => Promise.all(at.map((t) => call(db, me, `insert into flashcards.reviews (card_id, reviewed_at, rating, kind)
    select id, $2, 1, 1 from flashcards.cards where note_id = $1 order by id limit 1`, [notes[front], t])))
  await miss('Işık', '2026-12-20T15:00:00Z', '2026-12-21T08:00:00Z') // 3am: the same study day
  await miss('şiş', '2026-12-20T15:00:00Z', '2026-12-22T15:00:00Z')
  await miss('light', '2026-10-01T15:00:00Z', '2026-12-22T15:00:00Z')
  const same = async () => {
    const { s } = (await call(db, me, 'select flashcards.stats($1, 30) s', [day]))[0]
    const { rows } = await db.query('select distinct note_id from flashcards.cards where id = any($1)', [s.weak.map((w) => w.card_id)])
    assert.deepEqual((await browse(db, { p_state: 'weak' })).rows.map((r) => r.note_id), rows.map((r) => r.note_id))
  }
  assert.deepEqual(await fronts(db, { p_state: 'weak' }), ['şiş'])
  await same()
})

test('a word shows its cards and history, and its tags can be changed', async () => {
  const { db, notes } = await fill(), id = notes['şiş']
  await call(db, me, `insert into flashcards.reviews (card_id, reviewed_at, rating, kind, interval, duration_ms) select id, now(), 3, 1, 9, 4400 from flashcards.cards where note_id = $1 and state = 'review'`, [id])
  const [{ w }] = await call(db, me, 'select flashcards.word($1) w', [id])
  assert.deepEqual(w.cards.map((c) => [c.deck, c.template.name]).sort(), [['A', 'One'], ['B', 'Two']])
  assert.deepEqual([w.reviews.length - 4, w.reviews[0].rating, w.reviews[0].interval, w.reviews[0].seconds], [1, 3, 9, 4])
  const tag = (tags, uid = me, note = id) => call(db, uid, 'select flashcards.set_tags($1, $2) t', [note, tags])
  assert.deepEqual((await tag([' v ', 'food', '', 'v']))[0].t, ['v', 'food'])
  assert.deepEqual((await call(db, me, 'select * from flashcards.tag_list()')).map((r) => [r.tag, +r.words]), [['food', 2], ['v', 2]])
  await assert.rejects(tag(['two words']), /space/)
  await assert.rejects(tag(['x'], other), /word not found/)
  await assert.rejects(tag(['x'], null), /permission denied/)
  await assert.rejects(browse(db, {}, null), /permission denied/)
  assert.equal((await browse(db, {}, other)).total, 0)
  assert.equal((await call(db, other, 'select flashcards.word($1) w', [id]))[0].w, null)
})

const change = async (db, p_action, notes, { deck = null, value = null, uid = me, request = randomUUID() } = {}) =>
  [+(await call(db, uid, 'select flashcards.change_words($1, $2, $3, $4, $5) n', [request, p_action, notes, deck, value]))[0].n, request]
const undo = async (db, request, uid = me) => (await call(db, uid, 'select flashcards.undo_change($1) u', [request]))[0].u
const all = async (db) => (await db.query(`select (select jsonb_agg(to_jsonb(c) order by id) from flashcards.cards c) c, (select jsonb_agg(to_jsonb(n) order by id) from flashcards.notes n) n`)).rows[0]

test('every bulk change reaches the right cards, and undo puts everything back exactly', async () => {
  const { db, decks, notes } = await fill(), ids = (await browse(db, { p_ids: true })).ids, was = await all(db)
  assert.deepEqual([...ids].sort(), Object.values(notes).sort())
  await db.exec(script('update')) // running the script again is safe
  const say = (sql) => db.query(sql).then((r) => r.rows.map((x) => Object.values(x)[0]))
  for (const [action, options, n, sql, expected] of [
    ['move', { value: decks.B }, 2, `select count(*)::int from flashcards.cards where deck_id = ${decks.B}`, [5]],
    ['move', { value: decks.B, deck: decks['A::x'] }, 1, `select count(*)::int from flashcards.cards where deck_id = ${decks.B}`, [4]],
    ['suspend', { deck: decks.A }, 2, `select count(*)::int from flashcards.cards where suspended`, [3]],
    ['unsuspend', {}, 1, `select count(*)::int from flashcards.cards where suspended`, [0]],
    ['reset', {}, 3, `select count(*)::int from flashcards.cards where state = 'new' and due_on is null and due_at is null and reps = 0`, [5]],
    ['due', { value: '2026-12-31' }, 3, `select due_on::text from flashcards.cards where state <> 'new'`, ['2026-12-31', '2026-12-31', '2026-12-31']],
    ['tag', { value: 'food, extra  food', deck: decks.A }, 4, `select tags from flashcards.notes order by id`, [['food', 'extra'], ['food', 'extra'], ['v', 'food', 'extra'], ['food', 'extra']]],
    ['untag', { value: 'food' }, 2, `select tags from flashcards.notes order by id`, [[], [], ['v'], []]],
  ]) {
    const [changed, request] = await change(db, action, ids, options)
    assert.equal(changed, n, action)
    assert.deepEqual(await say(sql), expected, action)
    assert.equal((await change(db, action, ids, { ...options, request }))[0], n, 'the same request again')
    assert.deepEqual(await undo(db, request), { restored: n, skipped: 0 }, action)
    assert.deepEqual(await all(db), was, `${action} undone`)
    await assert.rejects(undo(db, request), /nothing left/)
  }
})

test('undo leaves alone what changed since, and only the latest change can be undone', async () => {
  const { db, decks, notes } = await fill(), ids = Object.values(notes)
  const [, first] = await change(db, 'suspend', ids)
  const [n, second] = await change(db, 'due', ids, { value: day })
  assert.equal(n, 3)
  await assert.rejects(undo(db, first), /nothing left/)
  await db.query(`update flashcards.cards set reps = reps + 1, due_on = '2027-03-01' where note_id = $1`, [notes['Işık']]) // studied meanwhile
  assert.deepEqual(await undo(db, second), { restored: 2, skipped: 1 })
  assert.equal((await db.query(`select due_on::text d from flashcards.cards where note_id = $1`, [notes['Işık']])).rows[0].d, '2027-03-01')
  // Moved out of a deck that is then deleted: undo can't put the card back there.
  const [, moved] = await change(db, 'move', [notes['Işık']], { value: decks.B })
  await call(db, me, 'select flashcards.delete_deck($1, 0)', [decks['A::x']])
  assert.deepEqual(await undo(db, moved), { restored: 0, skipped: 1 })
  assert.equal((await change(db, 'suspend', [notes['light']]))[0], 0, 'already suspended')
})

test('deleting words takes their cards everywhere but keeps past answers, and strangers change nothing', async () => {
  const { db, decks, notes } = await fill(), id = notes['şiş'], ids = Object.values(notes), was = await all(db)
  const count = async (n, deck) => (await call(db, me, 'select flashcards.count_chosen($1, $2) c', [n, deck]))[0].c
  assert.deepEqual(await count(ids, decks.A), { words: 4, everywhere: 5, cards: 2, suspended: 0, studied: 1 })
  assert.deepEqual(await count(ids, null), { words: 4, everywhere: 5, cards: 5, suspended: 1, studied: 3 })
  const remove = (uid, n, cards) => call(db, uid, 'select flashcards.delete_words($1, $2)', [n, cards])
  await assert.rejects(remove(me, [id], 1), /changed since/)
  await assert.rejects(remove(other, [id], 2), /changed since/)
  await assert.rejects(remove(null, [id], 2), /permission denied/)
  await assert.rejects(change(db, 'suspend', ids, { uid: null }), /permission denied/)
  assert.equal((await change(db, 'suspend', ids, { uid: other }))[0], 0)
  await assert.rejects(change(db, 'move', ids, { value: 999 }), /deck not found/)
  await assert.rejects(change(db, 'tag', ids, { value: ' , ' }), /Type a tag/)
  await assert.rejects(change(db, 'explode', ids), /unknown action/)
  const [, request] = await change(db, 'suspend', [notes['light']])
  await assert.rejects(undo(db, request, other), /nothing left/)
  await undo(db, request)
  assert.deepEqual(await all(db), was)
  await remove(me, [id], 2)
  assert.deepEqual(await fronts(db), ['light', 'word one', 'Işık'])
  assert.deepEqual((await db.query('select count(*)::int n, count(card_id)::int c from flashcards.reviews')).rows[0], { n: 5, c: 1 })
})

test('a tag can be renamed, merged or removed on every word, and undone', async () => {
  const { db } = await fill(), was = await all(db)
  const tags = async () => Object.fromEntries((await call(db, me, 'select * from flashcards.tag_list()')).map((r) => [r.tag, +r.words]))
  const tag = async (from, to, uid = me, request = randomUUID()) => [+(await call(db, uid, 'select flashcards.change_tag($1, $2, $3) n', [request, from, to]))[0].n, request]
  for (const [from, to, n, expected] of [
    ['food', ' meal ', 2, { meal: 2, v: 1 }], ['food', 'v', 2, { v: 2 }], ['v', 'food', 1, { food: 2 }], ['food', null, 2, { v: 1 }], ['foo', 'v', 0, { food: 2, v: 1 }], ['v', 'v', 0, { food: 2, v: 1 }],
  ]) {
    const [changed, request] = await tag(from, to)
    assert.equal(changed, n, `${from} to ${to}`)
    assert.deepEqual(await tags(), expected)
    assert.equal((await tag(from, to, me, request))[0], n, 'the same request again')
    if (n) assert.deepEqual((await undo(db, request)), { restored: n, skipped: 0 })
    assert.deepEqual(await all(db), was)
  }
  await assert.rejects(tag('food', 'two words'), /space or comma/)
  await assert.rejects(tag('food', ' '), /Type a tag/)
  assert.equal((await tag('food', 'x', other))[0], 0)
  await assert.rejects(tag('food', 'x', null), /permission denied/)
  assert.deepEqual(await all(db), was)
})

test('duplicates ignore capitals and formatting, but not Turkish letters or other decks', async () => {
  const { db, decks, notes } = await fill()
  const add = async (front, deck, type = 1) => as(db, me, async (tx) => {
    const id = (await tx.query('insert into flashcards.notes (note_type_id, fields) values ($1, $2) returning id', [type, type === 1 ? { Front: front, Back: '' } : { Turkish: front }])).rows[0].id
    await tx.query('insert into flashcards.cards (note_id, deck_id) values ($1, $2)', [id, decks[deck]])
    return id
  })
  const find = async (deck, word, style = 'english', note = null, uid = me) => (await call(db, uid, 'select flashcards.find_duplicates($1, $2, $3, $4) d', [decks[deck], word, style, note]))[0].d.map((d) => d.note_id)
  assert.deepEqual(await fronts(db, { p_state: 'duplicates' }), [])
  assert.deepEqual(await find('B', ' WORD  one '), [notes['wo<b>rd</b>&nbsp;one']])
  assert.deepEqual(await find('A', 'word one'), [], 'only in another deck')
  assert.deepEqual(await find('A', 'IŞIK', 'turkish'), [notes['Işık']], 'subdecks too, and Turkish capitals')
  assert.deepEqual(await find('B', 'sis'), [], 'ş is another letter')
  assert.deepEqual(await find('B', 'ŞİŞ', 'turkish'), [notes['şiş']])
  assert.deepEqual(await find('B', '  '), [])
  assert.deepEqual(await find('B', 'word one', 'english', null, other), [])

  const { rows: [{ id: turkish }] } = await as(db, me, (tx) => tx.query(`insert into flashcards.note_types (name, field_names, templates) values ('T', '{Turkish}', '[]') returning id`))
  const warm = await add('ılık', 'A::x', turkish), marrow = await add('ilik', 'A::x', turkish)
  assert.deepEqual(await find('A', 'ILIK', 'turkish'), [warm], 'subdecks too')
  assert.deepEqual(await find('A', 'İlik', 'turkish'), [marrow])
  assert.deepEqual(await fronts(db, { p_state: 'duplicates' }), [])

  const again = await add('<i>Light</i>', 'B'); await add('light', 'A')
  assert.deepEqual(await find('B', '', 'english', again), [notes.light], 'a saved card, against older ones')
  assert.deepEqual(await find('B', '', 'english', notes.light), [])
  await add('Şiş', 'A')
  assert.deepEqual((await browse(db, { p_state: 'duplicates' })).rows.map((r) => r.front), ['light', 'light', 'Light', 'Şiş', 'şiş'])
  assert.deepEqual(await fronts(db, { p_state: 'duplicates', p_deck: decks.B }), ['light', 'Light'])
  assert.deepEqual(await fronts(db, { p_state: 'duplicates', p_deck: decks.A }), ['Şiş', 'şiş'])
  assert.equal((await browse(db, { p_state: 'duplicates', p_ids: true })).ids.length, 5)
})
