import test from 'node:test'
import assert from 'node:assert/strict'
import { Session } from '../web/src/session.ts'
import { outcomes, waitLabel } from '../web/src/schedule.ts'
import { face, toHtml, toText } from '../web/src/card.ts'

const settings = { timezone: 'UTC', rollover_hour: 4, desired_retention: 0.85, fsrs_params: null,
  learning_steps_min: [1, 10], relearning_steps_min: [10], max_interval_days: 36500 }
const fresh = { state: 'new', due_at: null, due_on: null, interval_days: 0, steps_left: 0, stability: null,
  difficulty: null, last_review_at: null, reps: 0, lapses: 0 }
const known = { ...fresh, state: 'review', due_on: '2026-12-24', interval_days: 5, stability: 5, difficulty: 5,
  last_review_at: '2026-12-19T12:00:00Z', reps: 3 }

/** A pretend server and clock. `cards` is a list of card states; ids count from 1. */
async function begin(cards, over = {}) {
  const t = { ms: Date.parse('2026-12-24T12:00:00Z'), log: [], down: null, loads: 0 }
  const db = new Map(cards.map((c, i) => [i + 1, { ...c, id: i + 1, note_id: i + 1, fields: { Front: `f${i + 1}` } }]))
  const write = (name, f) => async (...a) => { await null; if (t.down) throw new Error(t.down); t.log.push([name, a[0]?.id ?? a[0], a[1]]); f(...a) }
  const undo = new Map()
  const api = {
    async queue(today) {
      t.loads++
      const all = [...db.values()].filter((c) => !c.suspended)
      const main = all.filter((c) => c.state === 'new' || (c.due_on && c.due_on <= today)).map((c) => ({ id: c.id, kind: c.state === 'new' ? 'new' : 'due' }))
      const n = main.filter((c) => c.kind === 'new').length
      return { main: main.slice(0, over.batch ?? 500), learning: all.filter((c) => c.due_at).map((c) => ({ id: c.id, due_at: c.due_at })), new_total: n, due_total: main.length - n }
    },
    cards: async (ids) => ids.filter((id) => db.has(id)).map((id) => ({ ...db.get(id) })),
    answer: write('answer', (req, card, after) => { undo.set(req, db.get(card.id)); db.set(card.id, { ...db.get(card.id), ...after }) }),
    undo: write('undo', (req) => { const c = undo.get(req); db.set(c.id, c) }),
    suspend: write('suspend', (id, on) => { db.get(id).suspended = on }),
    edit: write('edit', (id, fields) => { db.get(id).fields = fields }),
  }
  const s = new Session(api, settings, () => {}, () => new Date(t.ms))
  await s.load()
  const settle = () => new Promise((r) => setTimeout(r, 5))
  return { s, t, db, settle, later: (min) => { t.ms += min * 60000 } }
}

test('learning cards come back when due, then early once nothing else is left', async () => {
  const { s, later } = await begin([fresh, known, known])
  assert.equal(s.current.id, 1)
  await s.answer(1, 0)
  assert.equal(s.current.id, 2)
  assert.deepEqual(s.counts, { new: 0, learning: 1, due: 2 })
  later(2)
  await s.answer(3, 0) // the learning card is due now, so it goes ahead of card 3
  assert.equal(s.current.id, 1)
  await s.answer(3, 0) // next step: 10 minutes
  assert.equal(s.current.id, 3)
  await s.answer(3, 0)
  assert.equal(s.current.id, 1) // shown early instead of making you wait
  await s.answer(3, 0)
  assert.ok(s.done && !s.nextAt)
})

test('undo steps back through answers, edits and suspending', async () => {
  const { s, db, settle } = await begin([known, known, fresh])
  const start = structuredClone([...db.values()])
  await s.answer(1, 0)
  s.edit({ Front: 'changed' })
  assert.equal(s.current.fields.Front, 'changed')
  await s.suspend()
  await settle()
  assert.equal(db.get(1).state, 'relearning')
  assert.ok(db.get(2).suspended && db.get(2).fields.Front === 'changed')
  s.undo(); assert.equal(s.current.id, 2)
  s.undo(); assert.equal(s.current.fields.Front, 'f2')
  s.undo(); assert.equal(s.current.id, 1); assert.equal(s.current.state, 'review')
  await settle()
  assert.deepEqual([...db.values()].map((c) => ({ ...c, suspended: undefined })), start.map((c) => ({ ...c, suspended: undefined })))
  assert.deepEqual(s.counts, { new: 1, learning: 0, due: 2 })
  await s.answer(3, 0)
  assert.equal(s.current.id, 2)
})

test('a lost connection holds saves in order and retries them', async () => {
  const { s, t, db, settle } = await begin([known, known, known])
  t.down = 'offline'
  await s.answer(3, 0)
  await settle()
  assert.ok(s.failed && !s.failed.stale && s.unsaved)
  await s.answer(3, 0) // ignored until the first one is safe
  assert.equal(s.current.id, 2)
  t.down = null
  await s.retry()
  assert.equal(db.get(1).reps, 4)
  assert.ok(!s.failed && !s.unsaved)
  await s.answer(3, 0); await settle()
  assert.equal(db.get(2).reps, 4)
})

test('a card changed on another device: reload carries on from the server', async () => {
  const { s, t, settle } = await begin([known, known])
  t.down = 'card changed elsewhere'
  await s.answer(3, 0); await settle()
  assert.ok(s.failed.stale)
  t.down = null
  await s.load()
  assert.ok(!s.failed && s.current)
  assert.equal(t.log.length, 0)
})

test('it fetches more when the loaded part runs out, and starts over on a new study day', async () => {
  const { s, t, later } = await begin([known, known, known, { ...known, due_on: '2026-12-25' }], { batch: 2 })
  assert.equal(s.counts.due, 3)
  await s.answer(4, 0); await s.answer(4, 0)
  assert.equal(t.loads, 2)
  assert.equal(s.current.id, 3)
  later(17 * 60) // past 4am
  await s.answer(4, 0)
  assert.equal(s.current.id, 4)
})

test('a word missed often needs a second Good, 10 minutes after the first', () => {
  const at = (min) => new Date(Date.parse('2026-12-24T12:00:00Z') + min * 60000)
  const go = (card, rating, min) => outcomes(card, settings, at(min), 0)[rating]
  const third = go({ ...known, lapses: 2 }, 1, 0)
  assert.equal(third.interval, -600)
  assert.ok(go(third.card, 3, 10).interval >= 1) // as in Anki
  const fourth = go({ ...known, lapses: 3 }, 1, 0)
  assert.deepEqual([fourth.interval, fourth.card.lapses], [-600, 4])
  const once = go(fourth.card, 3, 10)
  assert.deepEqual([once.interval, once.card.state], [-600, 'relearning'])
  const twice = go(once.card, 3, 20)
  assert.ok(twice.interval >= 1 && twice.card.state === 'review')
  const again = go(once.card, 1, 20) // starts over, without counting as another miss
  assert.deepEqual([again.interval, again.card.lapses, go(again.card, 3, 30).interval], [-600, 4, -600])
  assert.ok(go(fourth.card, 4, 10).interval >= 1) // Easy skips the extra step
  assert.deepEqual([2, 3, 4].map((r) => go({ ...known, lapses: 9 }, r, 0).interval), [2, 3, 4].map((r) => go(known, r, 0).interval))
  assert.ok(go({ ...fourth.card, steps_left: 1 }, 3, 10).interval >= 1) // already waiting when this rule arrived
})

test('a learning step past the end of the study day waits for that day', () => {
  const o = outcomes(fresh, settings, new Date('2026-12-25T03:55:00Z'), 0)
  assert.ok(o[1].card.due_at && !o[1].card.due_on)
  assert.equal(o[3].card.due_on, '2026-12-25')
  assert.equal(o[3].card.due_at, null)
  assert.deepEqual([-30, -60, -600, 1, 29, 45, 400].map(waitLabel), ['<1m', '1m', '10m', '1d', '29d', '1.5mo', '1.1y'])
})

test('card designs: fields, sections, sounds, and the Turkish deck', () => {
  const base = { tags: ['n'], deck: 'A::B', note_type: 'Basic', template_ord: 0 }
  const basic = face({ ...base, fields: { Front: 'şey[sound:a &amp; b.mp3]', Back: 'thing' },
    template: { name: 'Card 1', front: '{{Front}}{{^Back}}none{{/Back}}', back: '{{FrontSide}}<hr>{{#Back}}{{Back}}{{/Back}}[sound:c.mp3]' } })
  assert.deepEqual(basic.front, { html: 'şey', sounds: ['a & b.mp3'] })
  assert.deepEqual(basic.back, { html: 'şey<hr>thing', sounds: ['c.mp3'] }) // the front's sound isn't repeated
  assert.deepEqual(basic.sentences, [])
  const f = { 'Turkish Word': 'ay', Etymology: 'tr', IPA: 'aj', Meaning: 'moon', 'Part of Speech': 'n', 'First Exs': 'Bir.', 'First Tra': 'One.', 'Second Exs': 'İki.', 'Second Tra': 'Two.',
    Audio: '[sound:w.mp3]', 'Audio 1': '[sound:1.mp3]', 'Audio 2': '[sound:2.mp3]', Notes: '' }
  const turkish = (template_ord) => face({ ...base, note_type: 'Turkish Vocabulary', template_ord, fields: f, template: { name: '', front: '<script>x</script>', back: '' } })
  assert.match(turkish(0).front.html, /ay <small class="ety ety-tr">\[tr\.\]/)
  assert.deepEqual([0, 1, 2, 3].map((n) => [turkish(n).front.sounds, turkish(n).back.sounds, turkish(n).sentences]), // sentences wait for their button, except as the question
    [[[], ['w.mp3'], ['1.mp3', '2.mp3']], [[], ['w.mp3'], ['1.mp3', '2.mp3']], [['1.mp3', '2.mp3'], [], []], [[], [], ['1.mp3', '2.mp3']]])
  assert.doesNotMatch(turkish(1).front.html, /ay\b/) // the answer isn't given away
  assert.doesNotMatch(turkish(0).back.html, /Notes|\{\{|script/)
  assert.equal(toHtml(toText('a<br>b'), 'a<br>b'), 'a<br>b')
  assert.equal(toHtml(toText('<ul>\n<li>x</li>\n</ul>'), '<ul>\n<li>x</li>\n</ul>'), '<ul>\n<li>x</li>\n</ul>')
})
