import test from 'node:test'
import assert from 'node:assert/strict'
import { openDb, script, as, USERS } from './fake-supabase.js'

const [me, other] = Object.values(USERS)
const change = (email) => script('change-login').replace('NEW-LOGIN-EMAIL', email)
const add = (db, uid) => as(db, uid, (tx) => tx.query(`insert into flashcards.decks (name) values ('x')`))
const upload = (db, uid) => as(db, uid, (tx) => tx.query(`insert into storage.objects values ('flashcards-media', $1)`, [`${uid}/a.mp3`]))
const policies = async (db) => (await db.query(`select tablename, policyname, permissive, roles, cmd, qual, with_check from pg_policies order by 1, 2`)).rows

test('the new login gets in, the old one is shut out, and the rules match a fresh setup', async () => {
  const db = await openDb()
  await db.exec(change('other@example.test'))
  await add(db, other); await upload(db, other)
  await assert.rejects(add(db, me), /row-level security/)
  await assert.rejects(upload(db, me), /row-level security/)
  assert.deepEqual((await as(db, me, (tx) => tx.query('select name from storage.objects'))).rows, [{ name: 'theirs.png' }])
  assert.deepEqual(await policies(db), await policies(await openDb('other@example.test')))
})

test('a wrong email, or cards already there, changes nothing', async () => {
  const db = await openDb(), before = await policies(db)
  await assert.rejects(db.exec(change('nobody@example.test')), /exactly one login/); await db.exec('rollback')
  await upload(db, me)
  await assert.rejects(db.exec(change('other@example.test')), /already cards or files/); await db.exec('rollback')
  assert.deepEqual(await policies(db), before)
})
