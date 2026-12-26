import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { serve, as, handle, script, SERVER, USERS } from './fake-supabase.js'
import { face } from '../web/src/card.ts'

const [me, other] = Object.values(USERS), KEY = 'sk-test-0123456789-abcdef'
const ENGLISH = { 'Part of Speech': 'noun', Definition: 'a <b>lucky</b> find', Example: 'one\ntwo' }
const query = async (db, uid, sql, args = []) => (await as(db, uid, (tx) => tx.query(sql, args))).rows

/** A real test server, plus an AI service whose replies the test decides. */
async function setup(t, reply, provider = 'openai', base = null) {
  const { db, server, port } = await serve(), url = `http://127.0.0.1:${port}`, sent = []
  t.after(() => server.close())
  await query(db, me, `insert into flashcards.settings (timezone) values ('UTC')`)
  await query(db, me, 'select flashcards.save_ai($1, $2, $3, $4)', [provider, base, 'some-model', KEY])
  const [{ id: deck }] = await query(db, me, `select flashcards.create_deck('Words') id`)
  const env = { url, secret: SERVER, fetch: async (to, init) => {
    if (String(to).startsWith(url)) return fetch(to, init)
    sent.push({ url: String(to), headers: Object.fromEntries(new Headers(init.headers)), body: init.body && JSON.parse(init.body) })
    return reply(sent.length, String(to))
  } }
  const ask = async (body, uid = me) => {
    const res = await handle(new Request('http://x', { method: 'POST', headers: { authorization: `Bearer x.${uid}`, apikey: 'pub' }, body: JSON.stringify(body) }), env)
    const text = await res.text()
    assert.ok(!text.includes(KEY), 'the key must never come back')
    return { status: res.status, ...JSON.parse(text) }
  }
  return { db, deck, ask, sent }
}
const openai = (card) => Response.json({ choices: [{ message: { content: typeof card === 'string' ? card : JSON.stringify(card) } }] })
const claude = (text, stop_reason = 'end_turn') => Response.json({ id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason, usage: {},
  content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'text', text }] })

test('each service is asked at its own address, in its own format', async (t) => {
  for (const [provider, base, address] of [['openai', null, 'https://api.openai.com/v1'], ['gemini', null, 'https://generativelanguage.googleapis.com/v1beta/openai'],
    ['openrouter', null, 'https://openrouter.ai/api/v1'], ['custom', 'https://llm.example/v1/', 'https://llm.example/v1']]) {
    const { ask, sent } = await setup(t, () => openai(ENGLISH), provider, base)
    assert.equal((await ask({ action: 'test' })).status, 200)
    assert.deepEqual([sent[0].url, sent[0].headers.authorization, sent[0].body.model], [`${address}/chat/completions`, `Bearer ${KEY}`, 'some-model'])
  }
  const { ask, sent } = await setup(t, () => claude(JSON.stringify(ENGLISH)), 'anthropic')
  assert.equal((await ask({ action: 'test' })).fields.Definition, 'a &lt;b&gt;lucky&lt;/b&gt; find')
  assert.deepEqual([sent[0].url, sent[0].headers.authorization, sent[0].body.output_config.format.type], ['https://api.anthropic.com/v1/messages', `Bearer ${KEY}`, 'json_schema'])
})

test('a card is saved once, comes up first, and shows on both sides', async (t) => {
  const { db, deck, ask, sent } = await setup(t, () => openai('Here you go:\n```json\n' + JSON.stringify(ENGLISH) + '\n```'))
  await ask({ action: 'add', request: randomUUID(), deck, style: 'english', word: 'older', note: '' })
  const request = randomUUID(), add = { action: 'add', request, deck, style: 'english', word: ' trouvaille ', note: 'a <i>lucky\nfind' }
  const { card } = await ask(add)
  assert.equal((await ask(add)).card.id, card.id) // the reply was lost and the phone tried again
  assert.equal((await query(db, me, 'select 1 from flashcards.notes')).length, 2)
  assert.match(sent[1].body.messages[1].content, /lucky/) // helps choose the meaning
  assert.equal(face(card).front.html, '<p class="word">trouvaille</p>')
  assert.match(face(card).back.html, /a &lt;b&gt;lucky.*one<br>two.*a &lt;i&gt;lucky<br>find/s)
  const [{ q }] = await query(db, me, `select flashcards.study_queue($1, '2026-12-24') q`, [deck])
  assert.equal(q.main[0].id, card.id)
  await query(db, me, 'select flashcards.remove_note($1)', [card.note_id])
  assert.equal((await query(db, me, 'select 1 from flashcards.cards')).length, 1)
})

test('Turkish always goes on the front, and notes on ideas stay out of the request', async (t) => {
  const tr = { Turkish: 'merak', 'Part of Speech': 'noun', English: 'curiosity', Example: 'Merak ettim.', 'Example Translation': 'I wondered.' }
  const { deck, ask, sent } = await setup(t, (n) => openai(n === 1 ? tr : { Description: 'General.' }))
  const a = await ask({ action: 'add', request: randomUUID(), deck, style: 'turkish', word: 'curiosity', note: '' })
  assert.match(face(a.card).front.html, /merak/)
  const b = await ask({ action: 'add', request: randomUUID(), deck, style: 'idea', word: 'emergence', note: 'From chapter 3 of Secret Book' })
  assert.match(face(b.card).back.html, /General\..*From chapter 3 of Secret Book/)
  assert.ok(!JSON.stringify(sent[1].body).includes('Secret Book'))
})

test('spoken words are sorted into a word and a note, and nothing is saved', async (t) => {
  const { db, ask, sent } = await setup(t, (n) => openai(n === 1 ? { word: ' R&D ', note: '' } : { word: '', note: 'x' }))
  const a = await ask({ action: 'hear', style: 'english', heard: 'um add R and D' })
  assert.deepEqual([a.status, a.word, a.note], [200, 'R&D', '']) // for the form, so not HTML
  assert.match(sent[0].body.messages[1].content, /um add R and D/)
  assert.match((await ask({ action: 'hear', style: 'turkish', heard: 'merak' })).error, /didn't fit/) // a word is needed
  assert.equal(sent.length, 3)
  assert.equal((await ask({ action: 'hear', style: 'idea', heard: 'emergence, from Secret Book' })).status, 400)
  assert.equal((await ask({ action: 'hear', style: 'english', heard: ' ' })).status, 400)
  assert.equal(sent.length, 3)
  assert.equal((await query(db, me, 'select 1 from flashcards.notes')).length, 0)
})

test('bad answers are asked for once more, then nothing is saved', async (t) => {
  const { db, deck, ask, sent } = await setup(t, (n) => openai(n === 1 ? 'no' : n === 2 ? ENGLISH : { Definition: 'only this' }))
  const add = () => ask({ action: 'add', request: randomUUID(), deck, style: 'english', word: 'x', note: '' })
  assert.equal((await add()).status, 200)
  assert.match((await add()).error, /didn't fit/)
  assert.equal(sent.length, 4)
  assert.equal((await query(db, me, 'select 1 from flashcards.notes')).length, 1)
})

test('problems with the AI service are explained without showing the key', async (t) => {
  const a = await setup(t, () => Response.json({ error: { message: `Incorrect API key provided: ${KEY}` } }, { status: 401 }))
  assert.match((await a.ask({ action: 'models' })).error, /didn't accept the key.*\(key\)/)
  const b = await setup(t, () => Response.json({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 }), 'anthropic')
  assert.match((await b.ask({ action: 'models' })).error, /didn't accept the key.*invalid x-api-key/)
  const c = await setup(t, () => claude('', 'refusal'), 'anthropic')
  assert.match((await c.ask({ action: 'test' })).error, /declined/)
  const d = await setup(t, () => { throw new TypeError('no network') })
  assert.match((await d.ask({ action: 'test' })).error, /Couldn't reach/)
})

test('only the models that can write are listed', async (t) => {
  const a = await setup(t, () => Response.json({ data: [{ id: 'models/gemini-b' }, { id: 'text-embedding-3' }, { id: 'models/gemini-a' }] }), 'gemini')
  assert.deepEqual((await a.ask({ action: 'models' })).models, ['gemini-a', 'gemini-b'])
  const b = await setup(t, () => Response.json({ data: [{ id: 'claude-x', type: 'model' }], has_more: false, first_id: 'claude-x', last_id: 'claude-x' }), 'anthropic')
  assert.deepEqual((await b.ask({ action: 'models' })).models, ['claude-x'])
})

test('the key can be saved but not read, and never moves to another service', async (t) => {
  const { db, ask, sent } = await setup(t, () => openai(ENGLISH))
  const saved = (uid) => query(db, uid, 'select provider, model, key_hint, has_key from flashcards.ai_settings')
  await assert.rejects(query(db, me, 'select api_key from flashcards.ai_settings'), /permission denied/)
  await assert.rejects(query(db, me, 'update flashcards.ai_settings set model = api_key'), /permission denied/)
  await assert.rejects(query(db, null, 'select provider from flashcards.ai_settings'), /permission denied/)
  assert.deepEqual(await saved(other), [])
  await assert.rejects(query(db, other, `select flashcards.save_ai('openai', null, 'm', 'k')`), /row-level security/)
  assert.match((await ask({ action: 'test' }, other)).error, /Add an AI key/)
  assert.equal((await ask({ action: 'test' }, 'nobody')).status, 401)
  assert.equal(sent.length, 0)
  await query(db, me, `select flashcards.save_ai('openai', null, 'new-model')`)
  assert.deepEqual(await saved(me), [{ provider: 'openai', model: 'new-model', key_hint: 'cdef', has_key: true }])
  await db.exec(script('update')) // running it again keeps the key
  assert.equal((await saved(me))[0].has_key, true)
  await query(db, me, `select flashcards.save_ai('custom', 'https://elsewhere.example/v1', 'm')`)
  assert.equal((await saved(me))[0].has_key, false)
  await assert.rejects(query(db, me, `select flashcards.save_ai('custom', 'http://plain.example', 'm')`), /violates check/)
})
