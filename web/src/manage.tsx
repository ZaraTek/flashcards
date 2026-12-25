import { useEffect, useRef, useState } from 'preact/hooks'
import type { ComponentChildren } from 'preact'
import { rpc } from './db'
import { Icon } from './icons'
import { listed, nameProblem, NO_LIMIT, type DeckRow } from './study'

// Changes are saved one after another. The deck list waits for them, so its counts are never a step behind.
let saving: Promise<unknown> = Promise.resolve()
export const decksSaved = () => saving
function save(name: string, args: object) {
  const job = saving.then(() => rpc(name, args))
  saving = job.catch(() => {})
  return job
}

const count = (n: number, one: string) => `${n.toLocaleString()} ${n === 1 ? one : one + 's'}`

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
      <p>This can't be undone. {archived > 0 && `It includes ${count(archived, 'archived subdeck')}. `}Your past study stays in your stats.{!d.made_here && ' Nothing is deleted in Anki, but importing again will skip this deck.'}{!d.archived && ' To hide it instead, use Archive.'}</p>
      {error && <p class="error" role="alert">{error}</p>}
      <div class="buttons"><button type="button" class="danger" disabled={busy} onClick={go}>{busy ? 'Deleting…' : `Delete ${count(cards, 'card')}`}</button>
        <button type="button" class="quiet" disabled={busy} onClick={onCancel}>Keep it</button></div>
    </div>
  )
}

function Edit({ deck: d, decks, onDone, onCancel }: { deck: DeckRow; decks: DeckRow[]; onDone: () => Promise<unknown>; onCancel: () => void }) {
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const parent = d.name.split('::').slice(0, -1).join('::')
  async function submit(e: SubmitEvent) {
    e.preventDefault()
    const f = new FormData(e.currentTarget as HTMLFormElement), label = String(f.get('name')).trim()
    const to = decks.find((x) => String(x.deck_id) === f.get('parent'))
    const problem = nameProblem(decks, to?.name ?? '', label, d)
    if (problem) return setError(problem)
    setBusy(true); setError('')
    try { await save('place_deck', { p_deck: d.deck_id, p_parent: to?.deck_id ?? null, p_label: label }); await onDone() }
    catch (err) { setError((err as Error).message); setBusy(false) }
  }
  if (deleting) return <Delete deck={d} decks={decks} onDone={onDone} onCancel={() => setDeleting(false)} />
  return (
    <form class="panel" onSubmit={submit}>
      <label>Name<input name="name" required maxLength={100} autocomplete="off" defaultValue={d.label} /></label>
      <label>Inside<select name="parent" defaultValue={String(decks.find((x) => x.name === parent)?.deck_id ?? '')}>
        <option value="">No other deck</option>
        {decks.filter((x) => !x.archived && x !== d && !x.name.startsWith(d.name + '::')).map((x) => (
          <option key={x.deck_id} value={String(x.deck_id)} selected={x.name === parent}>{'\u2003'.repeat(x.depth)}{x.label}</option>))}</select></label>
      {error && <p class="error" role="alert">{error}</p>}
      <div class="buttons"><button disabled={busy}>{busy ? 'Saving…' : 'Save'}</button><button type="button" class="quiet" disabled={busy} onClick={onCancel}>Cancel</button>
        <button type="button" class="quiet warn" disabled={busy} onClick={() => setDeleting(true)}>Delete deck…</button></div>
    </form>
  )
}

function Limit({ deck: d, name, rpcName, value, onStatus }: { deck: DeckRow; name: string; rpcName: string; value: string; onStatus: (s: string) => void }) {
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
    } catch (err) { onStatus(`Not saved: ${(err as Error).message}`) }
  }
  return (
    <label>{name}<input type="number" inputmode="numeric" min="0" max={NO_LIMIT - 1} step="1" placeholder="No limit" defaultValue={value}
      aria-label={`${name} a day in ${d.label}`} onChange={change} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} /></label>
  )
}

function Row({ deck: d, onArchive, onEdit, children }: { deck: DeckRow; onArchive: () => void; onEdit: () => void; children?: ComponentChildren }) {
  const [status, setStatus] = useState('')
  return (
    <div class="line limit" style={{ marginLeft: `${Math.min(d.depth, 3) * 0.8}rem` }}>
      <span><span class="name">{d.label}</span>
        <span class="actions"><button class="quiet" aria-label={`Archive ${d.label}`} onClick={onArchive}>Archive</button>
          <button class="quiet" aria-label={`Edit ${d.label}`} aria-expanded={!!children} onClick={onEdit}>Edit</button>
          <small role="status">{status || `${d.new_total.toLocaleString()} new, ${d.due_total.toLocaleString()} due`}</small></span></span>
      <div class="limits">
        <Limit deck={d} name="New cards" rpcName="set_new_limit" value={d.new_limit! >= NO_LIMIT ? '' : String(d.new_limit)} onStatus={setStatus} />
        <Limit deck={d} name="Reviews" rpcName="set_review_limit" value={d.review_limit == null ? '' : String(d.review_limit)} onStatus={setStatus} />
      </div>
      {children}
    </div>
  )
}

export function Manage({ load, onBack }: { load: () => Promise<DeckRow[]>; onBack: () => void }) {
  const [decks, setDecks] = useState<DeckRow[] | null>(null)
  const [error, setError] = useState('')
  const [open, setOpen] = useState<number | null>(null) // the deck being edited, or deleted from the archive
  const refresh = () => load().then(setDecks)
  const run = (f: () => Promise<unknown>) => { setError(''); f().catch((e) => setError((e as Error).message)) }
  useEffect(() => run(refresh), [])
  const archive = (d: DeckRow, on: boolean) => run(async () => { await save('set_archived', { p_deck: d.deck_id, p_archived: on }); await refresh() })
  const close = async () => { await refresh(); setOpen(null) }
  const old = decks?.some((d) => d.new_limit === undefined || d.review_limit === undefined)
  const shown = decks?.filter(listed) ?? []
  // Only the deck that was archived is listed; its subdecks come back with it.
  const archived = decks?.filter((d) => d.archived && !decks.some((p) => p.archived && d.name.startsWith(p.name + '::'))) ?? []
  return (
    <main>
      <header class="bar"><button class="quiet" onClick={onBack}><Icon name="back" />Decks</button><h1>Manage decks</h1><span /></header>
      <p class="muted">Set the most new cards and reviews for each day, subdecks included. Leave a box blank for no limit. Reviews over the limit wait for another day, longest overdue first. Archiving hides a deck and its subdecks. Edit renames, moves or deletes one.</p>
      {error && <p class="error" role="alert">{error}</p>}
      {!decks && !error && <p class="muted">Loading…</p>}
      {old ? <p class="error" role="alert">Run database/update.sql in Supabase first, then reload this page.</p> : <>
        {shown.map((d) => <Row key={d.deck_id} deck={d} onArchive={() => archive(d, true)} onEdit={() => setOpen(open === d.deck_id ? null : d.deck_id)}>
          {open === d.deck_id && <Edit deck={d} decks={decks!} onDone={close} onCancel={() => setOpen(null)} />}</Row>)}
        {archived.length > 0 && <h2>Archived</h2>}
        {archived.map((d) => (
          <div class="row line limit" key={d.deck_id}><span><span class="name">{d.label}</span><small>{d.total.toLocaleString()} {d.total === 1 ? 'card' : 'cards'}{d.depth > 0 && `, from ${d.name.split('::').slice(0, -1).join(' › ')}`}</small></span>
            <button class="quiet" onClick={() => archive(d, false)}>Restore</button>
            <button class="quiet warn" aria-label={`Delete ${d.label}`} onClick={() => setOpen(d.deck_id)}>Delete…</button>
            {open === d.deck_id && <Delete deck={d} decks={decks!} onDone={close} onCancel={() => setOpen(null)} />}</div>
        ))}
      </>}
    </main>
  )
}
