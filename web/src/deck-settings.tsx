import { useRef, useState } from 'preact/hooks'
import { rpc } from './db'
import { count } from './format'
import { nameProblem, NO_LIMIT, type DeckRow } from './study'

// Changes are saved one after another. The deck list waits for them, so its counts are never a step behind.
let saving: Promise<unknown> = Promise.resolve()
export const decksSaved = () => saving
function save(name: string, args: object) {
  const job = saving.then(() => rpc(name, args))
  saving = job.catch(() => {})
  return job
}

/** Asks before deleting, naming everything that would go. */
function Delete({ deck: d, decks, onDone, onCancel }: { deck: DeckRow; decks: DeckRow[]; onDone: () => Promise<unknown>; onCancel: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const subs = decks.filter((x) => x.name.startsWith(d.name + '::'))
  const cards = subs.reduce((n, x) => n + x.own, d.own), archived = d.archived ? 0 : subs.filter((x) => x.archived).length
  async function go() {
    setBusy(true); setError('')
    try { await save('delete_deck', { p_deck: d.deck_id, p_cards: cards }); await onDone() } catch (e) { setError((e as Error).message); setBusy(false) }
  }
  return (
    <div class="panel" role="group" aria-label={`Delete ${d.label}`}>
      <p><strong>Delete {d.label}{subs.length > 0 && `, its ${count(subs.length, 'subdeck')}`}{subs.length > 0 ? ' and ' : ' and its '}{count(cards, 'card')}?</strong></p>
      <p>This can't be undone. {archived > 0 && `It includes ${count(archived, 'archived subdeck')}. `}Your past study stays in your stats.{!d.archived && ' To hide it instead, archive it.'}</p>
      {error && <p class="error" role="alert">{error}</p>}
      <div class="buttons"><button type="button" class="danger" disabled={busy} onClick={go}>{busy ? 'Deleting…' : `Delete ${count(cards, 'card')}`}</button>
        <button type="button" class="quiet" disabled={busy} onClick={onCancel}>Keep it</button></div>
    </div>
  )
}

/** Rename the deck, move it inside another, or both. */
function Place({ deck: d, decks, onDone }: { deck: DeckRow; decks: DeckRow[]; onDone: () => Promise<unknown> }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const parent = d.name.split('::').slice(0, -1).join('::')
  async function submit(e: SubmitEvent) {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement), label = String(f.get('name')).trim()
    const to = decks.find((x) => String(x.deck_id) === f.get('parent'))
    const problem = nameProblem(decks, to?.name ?? '', label, d)
    setStatus(''); setError(problem)
    if (problem) return
    setBusy(true)
    try { await save('place_deck', { p_deck: d.deck_id, p_parent: to?.deck_id ?? null, p_label: label }); await onDone(); setStatus('Saved') }
    catch (err) { setError((err as Error).message) }
    setBusy(false)
  }
  return (
    <form onSubmit={submit} onInput={() => setStatus('')}>
      <div class="pair">
        <label>Name<input name="name" required maxLength={100} autocomplete="off" defaultValue={d.label} /></label>
        <label>Inside<select name="parent">
          <option value="">No other deck</option>
          {decks.filter((x) => !x.archived && x !== d && !x.name.startsWith(d.name + '::')).map((x) => (
            <option key={x.deck_id} value={String(x.deck_id)} selected={x.name === parent}>{'\u2003'.repeat(x.depth)}{x.label}</option>))}</select></label>
      </div>
      {error && <p class="error" role="alert">{error}</p>}
      <div class="buttons"><button class="second" disabled={busy}>{busy ? 'Saving…' : 'Save name and place'}</button><small role="status">{status}</small></div>
    </form>
  )
}

function Limit({ deck: d, name, rpcName, value, onStatus, onSaved }: { deck: DeckRow; name: string; rpcName: string; value: string; onStatus: (s: string) => void; onSaved: () => Promise<unknown> }) {
  const saved = useRef(value)
  async function change(e: Event) {
    const input = e.currentTarget as HTMLInputElement, value = input.value.trim()
    if (!input.checkValidity()) return onStatus(`Use a whole number from 0 to ${(NO_LIMIT - 1).toLocaleString()}`)
    if (value === saved.current) return onStatus('')
    onStatus('Saving…')
    try {
      await save(rpcName, { p_deck: d.deck_id, p_limit: value === '' ? null : +value })
      saved.current = value
      onStatus('Saved')
      void onSaved()
    } catch (err) { onStatus(`Not saved: ${(err as Error).message}`) }
  }
  return (
    <label>{name}<input type="number" inputmode="numeric" min="0" max={NO_LIMIT - 1} step="1" placeholder="No limit" defaultValue={value}
      aria-label={`${name} in ${d.label}`} onChange={change} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} /></label>
  )
}

/** Everything about one deck except its words. `onChange` reloads the decks; `onGone` is for after deleting. */
export function DeckSettings({ deck: d, decks, onChange, onGone }: { deck: DeckRow; decks: DeckRow[]; onChange: () => Promise<unknown>; onGone: () => Promise<unknown> }) {
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [deleting, setDeleting] = useState(false)
  // Archiving hides subdecks too, and they come back with the deck that was archived.
  const above = decks.find((x) => x.archived && d.name.startsWith(x.name + '::'))
  async function archive(on: boolean) {
    setBusy(true); setError('')
    try { await save('set_archived', { p_deck: d.deck_id, p_archived: on }); await onChange() } catch (e) { setError((e as Error).message) }
    setBusy(false)
  }
  if (deleting) return <section class="chart settings"><Delete deck={d} decks={decks} onDone={onGone} onCancel={() => setDeleting(false)} /></section>
  return (
    <section class="chart settings" aria-label={`Settings for ${d.label}`}>
      {d.archived ? <p>{above ? <>Archived along with <a href={`#browse/${above.deck_id}`}>{above.label}</a>. Restore that deck to bring this one back.</> : 'This deck is archived, so it and its subdecks are left out of your reviews.'}</p> : <>
        <div class="pair limits">
          <Limit deck={d} name="New cards a day" rpcName="set_new_limit" value={d.new_limit! >= NO_LIMIT ? '' : String(d.new_limit)} onStatus={setStatus} onSaved={onChange} />
          <Limit deck={d} name="Reviews a day" rpcName="set_review_limit" value={d.review_limit == null ? '' : String(d.review_limit)} onStatus={setStatus} onSaved={onChange} />
        </div>
        <p><small role="status">{status || 'Limits include subdecks. Reviews over the limit wait for another day, longest overdue first.'}</small></p>
        <Place deck={d} decks={decks} onDone={onChange} />
      </>}
      {error && <p class="error" role="alert">{error}</p>}
      <div class="buttons ends">
        {!above && <button type="button" class="quiet" disabled={busy} onClick={() => archive(!d.archived)}>{d.archived ? 'Restore deck' : 'Archive deck'}</button>}
        <button type="button" class="quiet warn" disabled={busy} onClick={() => setDeleting(true)}>Delete deck…</button></div>
    </section>
  )
}
