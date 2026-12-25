import { useEffect, useState } from 'preact/hooks'
import { LAST_DECK } from './add'
import { rpc } from './db'
import { Icon } from './icons'
import { nameProblem, type DeckRow } from './study'

export function NewDeck({ load, onBack }: { load: () => Promise<DeckRow[]>; onBack: () => void }) {
  const [decks, setDecks] = useState<DeckRow[] | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useEffect(() => { load().then(setDecks, (e) => setError((e as Error).message)) }, [])
  async function submit(e: SubmitEvent) {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement)
    const label = String(f.get('name')).trim(), parent = String(f.get('parent'))
    const problem = nameProblem(decks!, parent, label)
    if (problem) return setError(problem)
    const name = parent ? `${parent}::${label}` : label
    setBusy(true); setError('')
    try {
      const id = await rpc<number>('create_deck', { p_name: name })
      localStorage.setItem(LAST_DECK, String(id)) // so New card starts with it
      onBack()
    } catch (err) { setError((err as Error).message); setBusy(false) }
  }
  return (
    <main>
      <header class="bar"><button class="quiet" onClick={onBack}><Icon name="back" />Decks</button><h1>New deck</h1><span /></header>
      {error && <p class="error" role="alert">{error}</p>}
      {!decks && !error && <p class="muted">Loading…</p>}
      {decks && <form class="form" onSubmit={submit}>
        <label>Name<input name="name" required maxLength={100} autocomplete="off" /></label>
        <label>Inside<select name="parent">
          <option value="">No other deck</option>
          {decks.filter((d) => !d.archived).map((d) => <option key={d.deck_id} value={d.name}>{'\u2003'.repeat(d.depth)}{d.label}</option>)}</select></label>
        <button disabled={busy}>{busy ? 'Creating…' : 'Create deck'}</button>
      </form>}
    </main>
  )
}
