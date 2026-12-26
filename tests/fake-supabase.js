// A small stand-in for Supabase: real Postgres (PGlite) running the real
// setup script and access rules in a project another app already uses, behind just the HTTP calls this project makes.
import { PGlite } from '@electric-sql/pglite'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'

// The server function names its library the way Supabase wants ("npm:..."); find our copy.
registerHooks({ resolve: (name, context, next) => name.startsWith('npm:@anthropic-ai/sdk')
  ? next('@anthropic-ai/sdk', { ...context, parentURL: import.meta.url }) : next(name, context) })
const { handle } = await import('../server/flashcards-ai.ts')

export const USERS = {
  'test@example.test': '11111111-1111-4111-8111-111111111111',
  'other@example.test': '22222222-2222-4222-8222-222222222222',
}
const PASSWORD = 'local-test-only'

// The app already in the project: same table names, and careless file rules.
const OTHER_APP = `
  create table public.notes (id int primary key, body text);
  create table public.settings (id int primary key);
  create table public.media (id int primary key);
  insert into public.notes values (1, 'other app');
  alter table public.notes enable row level security;
  create policy own_rows on public.notes for all to authenticated using (true) with check (true);
  grant all on all tables in schema public to anon, authenticated;
  insert into storage.buckets values ('media', 'media', false);
  insert into storage.objects values ('media', 'theirs.png');
  create policy own_media on storage.objects for all to public using (true) with check (true);`

export const script = (name) => readFileSync(new URL(`../database/${name}.sql`, import.meta.url), 'utf8')
export const setupSql = (email) => script('setup').replace('YOUR-LOGIN-EMAIL', email) + script('review') + script('update')

export async function openDb(owner = 'test@example.test') {
  const db = new PGlite()
  await db.exec(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create schema auth; create schema storage;
    grant usage on schema auth, storage, public to anon, authenticated;
    create table auth.users (id uuid primary key, email text);
    create function auth.uid() returns uuid language sql stable as
      $$ select nullif(current_setting('request.uid', true), '')::uuid $$;
    create table storage.buckets (id text primary key, name text, public boolean);
    create table storage.objects (bucket_id text, name text, primary key (bucket_id, name));
    alter table storage.objects enable row level security;
    grant all on storage.objects to authenticated, anon;
    create function storage.foldername(name text) returns text[] language sql immutable as
      $$ select (string_to_array(name, '/'))[1:array_length(string_to_array(name, '/'), 1) - 1] $$;
    insert into auth.users values ${Object.entries(USERS).map(([e, id]) => `('${id}', '${e}')`)};
    ${OTHER_APP}`)
  if (owner) await db.exec(setupSql(owner))
  return db
}

export const SERVER = 'sb_secret_test'
/** Run queries the way Supabase does: as the caller's role, under row security. */
export const as = (db, uid, fn) => db.transaction(async (tx) => {
  await tx.query(`select set_config('request.uid', $1, true)`, [uid === SERVER ? '' : uid ?? ''])
  await tx.exec(`set local role ${uid === SERVER ? 'service_role' : uid ? 'authenticated' : 'anon'}`)
  return fn(tx)
})

/** Stands in for AI services: an OpenAI-style one that knows a few words. */
export const pretendAi = async (url, init) => {
  if (!String(url).startsWith('https://ai.test/v1/')) return fetch(url, init)
  if (!init.headers.authorization.endsWith('good-key-for-local-tests')) return Response.json({ error: { message: 'Incorrect API key' } }, { status: 401 })
  if (url.endsWith('/models')) return Response.json({ data: [{ id: 'small-model' }, { id: 'large-model' }, { id: 'text-embedding' }] })
  await new Promise((r) => setTimeout(r, 700))
  const [system, user] = JSON.parse(init.body).messages.map((m) => m.content)
  const card = user.startsWith('Heard: ') ? { word: 'serendipity', note: 'from a podcast' }
    : system.includes('Turkish') ? { Turkish: 'merak', 'Part of Speech': 'noun', English: 'curiosity', Example: 'Merak ettiğim çok şey var.', 'Example Translation': 'There are many things I am curious about.' }
    : system.includes('concept') ? { Description: 'The idea that a system can show behaviour none of its parts have alone. Ant colonies and traffic jams are common examples.' }
    : { 'Part of Speech': 'noun', Definition: 'The luck of finding something good without looking for it.', Example: 'Meeting her on the wrong train was pure serendipity.' }
  if (user.includes('nonsense')) return Response.json({ choices: [{ message: { content: 'Sorry, no.' } }] })
  return Response.json({ choices: [{ message: { content: '```json\n' + JSON.stringify(card) + '\n```' } }] })
}

export async function serve(port = 0) {
  const db = await openDb()
  const files = new Map()
  const server = createServer(async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*',
        'access-control-allow-headers': '*, authorization, apikey, content-type, x-client-info, prefer, accept-profile, content-profile, x-supabase-api-version, x-retry-count', 'access-control-allow-methods': '*' })
      res.end(body === undefined ? '' : JSON.stringify(body))
    }
    if (req.method === 'OPTIONS') return send(204)
    const chunks = []
    for await (const c of req) chunks.push(c)
    const raw = Buffer.concat(chunks)
    const url = new URL(req.url, 'http://x')
    const json = () => JSON.parse(raw.toString() || '{}')
    const uid = req.headers.apikey === SERVER ? SERVER : Object.values(USERS).find((u) => (req.headers.authorization ?? '').includes(u)) ?? null
    // Like Supabase, a request that names no schema gets "public".
    const schema = req.headers[req.method === 'GET' ? 'accept-profile' : 'content-profile'] ?? 'public'
    try {
      if (!['public', 'flashcards'].includes(schema)) return send(406, { message: 'Invalid schema' })
      if (url.pathname === '/auth/v1/token') {
        const { email, password } = json()
        if (!USERS[email] || password !== PASSWORD) return send(400, { code: 'invalid_credentials', msg: 'Invalid login credentials' })
        const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
        const exp = Math.floor(Date.now() / 1000) + 3600
        const token = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: USERS[email], exp })}.${USERS[email]}`
        return send(200, { access_token: token, token_type: 'bearer', expires_in: 3600, expires_at: exp,
          refresh_token: 'r', user: { id: USERS[email], email, aud: 'authenticated', app_metadata: {}, user_metadata: {} } })
      }
      if (url.pathname === '/test/run-restore') { await db.exec(script('restore')); return send(200) }
      if (url.pathname === '/test/run-update') { await db.exec(script('update')); return send(200) } // as if pasted into the SQL Editor
      if (url.pathname === '/auth/v1/user') return uid ? send(200, { id: uid }) : send(401, { message: 'no user' })
      if (url.pathname === '/functions/v1/flashcards-ai') {
        const reply = await handle(new Request(url, { method: req.method, headers: req.headers, body: raw }),
          { url: `http://127.0.0.1:${server.address().port}`, secret: SERVER, fetch: pretendAi })
        return send(reply.status, await reply.json())
      }
      if (url.pathname.startsWith('/storage/v1/object/flashcards-media/')) {
        const name = decodeURIComponent(url.pathname.slice('/storage/v1/object/flashcards-media/'.length))
        if (req.method === 'GET') {
          const { rows } = await as(db, uid, (tx) => tx.query(
            `select 1 from storage.objects where bucket_id = 'flashcards-media' and name = $1`, [name]))
          if (!rows.length || !files.has(name)) return send(400, { statusCode: '404', message: 'Object not found' })
          res.writeHead(200, { 'content-type': files.get(name).type, 'access-control-allow-origin': '*' })
          return res.end(files.get(name).body)
        }
        await as(db, uid, (tx) => tx.query(`insert into storage.objects values ('flashcards-media', $1) on conflict do nothing`, [name]))
        files.set(name, { body: raw, type: req.headers['content-type'] })
        return send(200, { Key: name })
      }
      const [, rpc] = url.pathname.match(/^\/rest\/v1\/rpc\/(\w+)$/) ?? []
      const [, table] = url.pathname.match(/^\/rest\/v1\/(\w+)$/) ?? []
      if (rpc) {
        const args = json(), names = Object.keys(args)
        const { rows } = await as(db, uid, (tx) => tx.query(
          `select * from ${schema}.${rpc}(${names.map((n, i) => `${n} => $${i + 1}`)})`, names.map((n) => args[n])))
        return send(200, rows.length === 1 && rpc in rows[0] ? rows[0][rpc] : rows)
      }
      if (table && req.method === 'POST') {
        const body = [json()].flat(), cols = Object.keys(body[0])
        const [conflict] = [url.searchParams.get('on_conflict')]
        await as(db, uid, (tx) => tx.query(
          `insert into ${schema}.${table} (${cols}) select ${cols} from jsonb_populate_recordset(null::${schema}.${table}, $1)
           ${conflict ? `on conflict (${conflict}) do update set ${cols.map((c) => `${c} = excluded.${c}`)}` : ''}`,
          [JSON.stringify(body)]))
        return send(201)
      }
      if (table) {
        const q = url.searchParams
        const after = q.get('id')?.match(/^gt\.(\d+)$/)?.[1]
        const [column, id] = [...q].find(([, v]) => v.startsWith('eq.')) ?? []
        const { rows } = await as(db, uid, (tx) => tx.query(`select ${q.get('select')} from ${schema}.${table}
          ${column ? `where ${column} = '${id.slice(3)}'` : q.get('anki_id') === 'is.null' ? 'where anki_id is null' : after ? `where id > ${after}` : ''}
          ${q.get('order') ? `order by ${q.get('order')}` : ''} limit ${+(q.get('limit') ?? 1000)} offset ${+(q.get('offset') ?? 0)}`))
        return send(200, rows)
      }
      send(404, { message: 'not found' })
    } catch (e) { send(400, { message: e.message }) }
  })
  await new Promise((r) => server.listen(port, '127.0.0.1', r))
  return { db, server, port: server.address().port }
}

export { handle }

if (process.argv[1] === new URL(import.meta.url).pathname || process.argv.includes('--serve')) {
  const { port } = await serve(+(process.env.PORT ?? 54999))
  console.log(`fake Supabase on http://127.0.0.1:${port}`)
}
