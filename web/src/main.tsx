import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import type { Session } from '@supabase/supabase-js'
import { db, studyToday } from './db'
import { Icon } from './icons'
import { Add } from './add'
import { AiSettings } from './ai'
import { decksSaved, Manage } from './manage'
import { unlockAudio } from './media'
import { NewDeck } from './new-deck'
import { Review, Suspended } from './review'
import { LEARN_AHEAD_MS } from './session'
import { deckGroups, deckTree, listed, type DeckRow } from './study'
import { Stats } from './stats'
import { setTheme, theme, THEMES } from './theme'
import './style.css'

function Login() {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(e: SubmitEvent) {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    setBusy(true)
    setError('')
    const { error } = await db.auth.signInWithPassword({
      email: String(f.get('email')), password: String(f.get('password')),
    })
    setBusy(false)
    if (error) setError(error.message)
  }
  return (
    <main class="login">
      <img class="logo" src={`${import.meta.env.BASE_URL}icon.svg`} alt="" width="72" height="72" />
      <h1>Flashcards</h1>
      <form onSubmit={submit}>
        <label>Email<input name="email" type="email" autocomplete="username" required /></label>
        <label>Password<input name="password" type="password" autocomplete="current-password" required /></label>
        {error && <p class="error" role="alert">{error}</p>}
        <button disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </main>
  )
}

/** What's waiting in a deck, in words, leaving out the zeros. */
function Waiting({ deck: d }: { deck: DeckRow }) {
  const parts = ([[d.due_count, 'due'], [d.learning_count, 'learning', 'learn'], [d.new_count, 'new']] as const).filter(([n]) => n)
  return (
    <span class="waiting">
      {parts.length ? parts.map(([n, word, color = word]) => <span key={word} class={color}>{n.toLocaleString()} {word}</span>)
        : <span class="muted">{d.total ? 'Nothing due' : 'No cards yet'}</span>}
      {!!d.goal && <span class="muted">{(d.studied_today ?? 0).toLocaleString()} of {d.goal.toLocaleString()} reviews today</span>}
    </span>
  )
}

const DeckLink = ({ deck }: { deck: DeckRow }) => (
  <a href={`#deck/${deck.deck_id}`} onClick={unlockAudio}><span class="name">{deck.label}</span><Waiting deck={deck} /></a>
)

const OPEN_KEY = 'flashcards-open-decks'
function savedOpen(): number[] {
  try { return JSON.parse(localStorage.getItem(OPEN_KEY) ?? '[]') } catch { return [] }
}

function DeckList({ decks }: { decks: DeckRow[] }) {
  const [open, setOpen] = useState(savedOpen)
  function toggle(id: number) {
    const next = open.includes(id) ? open.filter((x) => x !== id) : [...open, id]
    setOpen(next)
    try { localStorage.setItem(OPEN_KEY, JSON.stringify(next)) } catch { /* only a convenience */ }
  }
  return (
    <ul class="decks">
      {deckGroups(decks).map(([top, ...subs]) => (
        <li class="deck" key={top.deck_id}>
          <DeckLink deck={top} />
          {subs.length > 0 && <button class="fold" aria-expanded={open.includes(top.deck_id)} aria-label={`Subdecks of ${top.label}`} onClick={() => toggle(top.deck_id)}>
            {subs.length} {subs.length === 1 ? 'subdeck' : 'subdecks'}<Icon name="open" /></button>}
          {open.includes(top.deck_id) && <ul>{subs.map((d) => (
            <li key={d.deck_id} class={d.depth - top.depth > 1 ? 'deep' : ''} style={{ '--in': d.depth - top.depth - 1 }}><DeckLink deck={d} /></li>))}</ul>}
        </li>
      ))}
    </ul>
  )
}

async function fetchDecks(): Promise<DeckRow[]> {
  await decksSaved()
  const counts = await db.rpc('deck_counts', {
    p_today: await studyToday(),
    p_now: new Date(Date.now() + LEARN_AHEAD_MS).toISOString(), // count what a session would show
  })
  if (counts.error) throw new Error(counts.error.message)
  const made = await db.from('decks').select('id').is('anki_id', null)
  if (made.error) throw new Error(made.error.message)
  const ids = new Set(made.data.map((d) => d.id))
  return deckTree(counts.data.map((d: DeckRow) => ({ ...d, made_here: ids.has(d.deck_id) })))
}

function Appearance() {
  const [now, setNow] = useState(theme)
  return (
    <fieldset class="theme"><legend>Appearance</legend><div class="pick">
      {THEMES.map(([value, name]) => <label key={value}><input type="radio" name="theme" value={value} checked={now === value} onChange={() => { setTheme(value); setNow(value) }} />{name}</label>)}
    </div></fieldset>
  )
}

function Decks() {
  const [decks, setDecks] = useState<DeckRow[] | null>(null)
  const [error, setError] = useState('')
  async function load() {
    try { setDecks((await fetchDecks()).filter(listed)); setError('') } catch (e) { setError((e as Error).message) }
  }
  useEffect(() => { load() }, [])
  const waiting = deckGroups(decks ?? []).reduce((n, [d]) => n + d.learning_count + d.due_count, 0)
  return (
    <main>
      <header class="today">
        <h1>Decks</h1>
        {!!decks?.length && <p>{waiting ? `${waiting.toLocaleString()} ${waiting === 1 ? 'review' : 'reviews'} waiting` : 'No reviews waiting'}</p>}
        {decks && <nav class="new-buttons"><a class="button" href="#new-card"><Icon name="add" />New card</a><a class="button second" href="#new-deck"><Icon name="add" />New deck</a></nav>}
      </header>
      {error && <p class="error" role="alert">{error} <button class="quiet" onClick={load}>Try again</button></p>}
      {!decks && !error && <p class="muted">Loading…</p>}
      {decks?.length === 0 && <p>No decks yet. Make one with New deck, or run the Anki import.</p>}
      {!!decks?.length && <DeckList decks={decks} />}
      <Appearance />
      <footer class="foot">
        {decks && <><a href="#manage">Manage decks</a><a href="#suspended">Suspended</a><a href="#ai">AI settings</a></>}
        <button class="quiet" onClick={() => db.auth.signOut({ scope: 'local' })}>Sign out</button>
      </footer>
    </main>
  )
}

/** The two main pages. The others open from these and have their own way back. */
const Tabs = ({ page }: { page: 'reviews' | 'stats' }) => (
  <nav class="tabs" aria-label="Main">
    <a href="#" aria-current={page === 'reviews' ? 'page' : undefined}><Icon name="cards" />Reviews</a>
    <a href="#stats" aria-current={page === 'stats' ? 'page' : undefined}><Icon name="stats" />Stats</a>
  </nav>
)

function App() {
  const [session, setSession] = useState<Session | null | undefined>()
  useEffect(() => {
    const { data } = db.auth.onAuthStateChange((_, s) => setSession(s))
    return () => data.subscription.unsubscribe()
  }, [])
  // The page lives after the #, so the back gesture and reloading both work.
  const [page, setPage] = useState(location.hash)
  useEffect(() => {
    const go = () => setPage(location.hash)
    addEventListener('hashchange', go)
    return () => removeEventListener('hashchange', go)
  }, [])
  const home = () => { location.hash = '' }
  if (session === undefined) return null
  if (!session) return <Login />
  const deck = /^#deck\/(\d+)$/.exec(page)
  if (deck) return <Review key={page} deck={+deck[1]} onBack={home} />
  if (page === '#suspended') return <Suspended onBack={home} />
  if (page === '#manage') return <Manage load={fetchDecks} onBack={home} />
  if (page === '#stats') return <><Stats load={fetchDecks} /><Tabs page="stats" /></>
  if (page === '#ai') return <AiSettings onBack={home} />
  if (page === '#new-deck') return <NewDeck load={fetchDecks} onBack={home} />
  if (page === '#new-card') return <Add load={fetchDecks} onBack={home} />
  return <><Decks key={session.user.id} /><Tabs page="reviews" /></>
}

render(<App />, document.getElementById('app')!)
