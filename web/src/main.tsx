import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import type { Session } from '@supabase/supabase-js'
import { db, studyToday } from './db'
import { Icon } from './icons'
import { Add } from './add'
import { AiSettings } from './ai'
import { Browse } from './browse'
import { decksSaved } from './deck-settings'
import { DeckList } from './decks'
import { unlockAudio } from './media'
import { NewDeck } from './new-deck'
import { Review } from './review'
import { LEARN_AHEAD_MS } from './session'
import { deckGroups, deckTree, listed, type DeckRow } from './study'
import { Stats } from './stats'
import { ThemeSwitch } from './theme'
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
        <ThemeSwitch />
        <h1>Decks</h1>
        {!!decks?.length && <p>{waiting ? `${waiting.toLocaleString()} ${waiting === 1 ? 'review' : 'reviews'} waiting` : 'No reviews waiting'}</p>}
        {decks && <nav class="new-buttons"><a class="button" href="#new-card"><Icon name="add" />New card</a><a class="button second" href="#new-deck"><Icon name="add" />New deck</a></nav>}
      </header>
      {error && <p class="error" role="alert">{error} <button class="quiet" onClick={load}>Try again</button></p>}
      {!decks && !error && <p class="muted">Loading…</p>}
      {decks?.length === 0 && <p>No decks yet. Make one with New deck, or run the Anki import.</p>}
      {!!decks?.length && <DeckList decks={decks} href={(d) => `#deck/${d.deck_id}`} info={(d) => <Waiting deck={d} />} onOpen={unlockAudio} />}
      <footer class="foot">
        <a href="#ai">AI settings</a>
        <button class="quiet" onClick={() => db.auth.signOut({ scope: 'local' })}>Sign out</button>
      </footer>
    </main>
  )
}

/** The main pages. The others open from these and have their own way back. */
const Tabs = ({ page }: { page: 'reviews' | 'browse' | 'stats' }) => (
  <nav class="tabs" aria-label="Main">
    <a href="#" aria-current={page === 'reviews' ? 'page' : undefined}><Icon name="cards" />Reviews</a>
    <a href="#browse" aria-current={page === 'browse' ? 'page' : undefined}><Icon name="search" />Browse</a>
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
  const browse = /^#browse(?:\/(all|tags|\d+)(?:\/(\d+))?)?$/.exec(page)
  if (browse) return <><Browse load={fetchDecks} place={browse[1] ?? ''} note={+browse[2] || null} /><Tabs page="browse" /></>
  if (page === '#stats') return <><Stats load={fetchDecks} /><Tabs page="stats" /></>
  if (page === '#ai') return <AiSettings onBack={home} />
  if (page === '#new-deck') return <NewDeck load={fetchDecks} onBack={home} />
  if (page === '#new-card') return <Add load={fetchDecks} onBack={home} />
  return <><Decks key={session.user.id} /><Tabs page="reviews" /></>
}

render(<App />, document.getElementById('app')!)
